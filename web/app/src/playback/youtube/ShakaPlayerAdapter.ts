// Ported from Kira (src/streaming/ShakaPlayerAdapter.ts),
// https://github.com/LuanRT/kira, MIT License, Copyright (c) LuanRT.
// Kira targets the published googlevideo 4.x API, which is what BitChord
// installs; googlevideo's own example already follows its unreleased head.
//
// Kept as close to the original as possible (build prompt §0: port first,
// simplify on evidence). Changes: Shaka's compiled build, BitChord's
// helpers, no ytc-bridge proxy for DRM license requests (BitChord never plays
// DRM content), and the non-null assertions strict TypeScript needs.

import shaka from 'shaka-player/dist/shaka-player.compiled';
import { proxyUrl } from '@/desktop/tauriBridge';

import {
  FormatKeyUtils,
  concatenateChunks,
  type CacheManager,
  type RequestMetadataManager,
  isGoogleVideoURL,
} from 'googlevideo/utils';
import { CompositeBuffer } from 'googlevideo/ump';
import {
  FormatInitializationMetadata,
  MediaHeader,
  NextRequestPolicy,
  ReloadPlaybackContext,
  SabrContextSendingPolicy,
  SabrContextUpdate,
  SabrError,
  SabrRedirect,
  SnackbarMessage,
  StreamProtectionStatus,
  UMPPartId,
} from 'googlevideo/protos';

import type { Part, SabrFormat } from 'googlevideo/shared-types';

import {
  type RequestFilter,
  type ResponseFilter,
  type SabrPlayerAdapter,
  type SabrRequestMetadata,
  type UmpProcessingResult
} from 'googlevideo/sabr-streaming-adapter';

import {
  asMap,
  createRecoverableError,
  headersToGenericObject,
  makeResponse
} from './shakaHelpers';

interface ShakaResponseArgs {
  uri: string;
  request: shaka.extern.Request;
  requestType: shaka.net.NetworkingEngine.RequestType;
  response: Response;
  arrayBuffer?: Uint8Array | ArrayBuffer;
}

const activeAdapters = new Set<ShakaPlayerAdapter>();
let schemeRouterRegistered = false;

function routeSchemeRequest(
  uri: string,
  request: shaka.extern.Request,
  requestType: shaka.net.NetworkingEngine.RequestType,
  progressUpdated: shaka.extern.ProgressUpdated,
  headersReceived: shaka.extern.HeadersReceived,
  config: shaka.extern.SchemePluginConfig,
): shaka.extern.IAbortableOperation<shaka.extern.Response> {
  for (const adapter of activeAdapters) {
    if (adapter.ownsRequestUri(uri)) {
      return adapter.parseRequest(uri, request, requestType, progressUpdated, headersReceived, config);
    }
  }
  return shaka.net.HttpFetchPlugin.parse(uri, request, requestType, progressUpdated, headersReceived, config);
}

function ensureSchemeRouterRegistered(): void {
  if (schemeRouterRegistered) return;
  const networkingEngine = shaka.net.NetworkingEngine;
  for (const scheme of ['http', 'https']) {
    networkingEngine.registerScheme(
      scheme,
      routeSchemeRequest,
      networkingEngine.PluginPriority.PREFERRED,
    );
  }
  schemeRouterRegistered = true;
}

/** Restores the real googlevideo URI when fetch() reports the local loopback proxy URL. */
export function resolveUpstreamResponseUri(originalUri: string, responseUrl?: string): string {
  if (!responseUrl) return originalUri;
  try {
    const parsed = new URL(responseUrl);
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
      const inner = parsed.searchParams.get('url');
      if (inner) return inner;
      return originalUri;
    }
    return responseUrl;
  } catch {
    return originalUri;
  }
}

interface UmpSegmentState {
  headerId: number;
  mediaHeader: MediaHeader;
  bufferedChunks: Uint8Array[];
  lastChunkSize: number;
}

// Stops parsing media headers after MEDIA_END so trailing segments cannot overwrite
// streamInfo.mediaHeader, enforces init-vs-media matching, and preserves partial UMP frames across chunks.
export class SafeSabrUmpProcessor {
  private buffer?: CompositeBuffer;
  private formatInitMetadata: FormatInitializationMetadata[] = [];
  private desiredHeaderId?: number;
  private partialSegments = new Map<number, UmpSegmentState>();
  private completed = false;
  private terminalResult?: UmpProcessingResult;

  constructor(
    private readonly requestMetadata: SabrRequestMetadata,
    private readonly cacheManager?: CacheManager,
  ) {}

  public processChunk(value: Uint8Array): UmpProcessingResult | undefined {
    const chunk = this.buffer ?? new CompositeBuffer();
    if (value.byteLength > 0) chunk.append(value);
    this.buffer = chunk;

    this.drainCompleteParts();

    if (this.terminalResult) {
      this.buffer = undefined;
      return this.terminalResult;
    }
    if (this.buffer && this.buffer.getLength() === 0) {
      this.buffer = undefined;
    }
    return undefined;
  }

  private drainCompleteParts(): void {
    while (this.buffer && this.buffer.getLength() > 0) {
      const [partType, afterType] = this.readVarInt(this.buffer, 0);
      if (partType < 0) return;
      const [partSize, headerLen] = this.readVarInt(this.buffer, afterType);
      if (partSize < 0) return;
      if (!this.buffer.canReadBytes(headerLen, partSize)) return;

      const afterHeader = this.buffer.split(headerLen).remainingBuffer;
      const splitResult = afterHeader.split(partSize);
      this.buffer = splitResult.remainingBuffer;

      const partResult = this.handlePart({
        type: partType,
        size: partSize,
        data: splitResult.extractedBuffer,
      });
      if (partResult && !this.terminalResult) {
        this.terminalResult = partResult;
        this.completed = true;
        this.desiredHeaderId = undefined;
        this.partialSegments.clear();
      }
    }
  }

  private readVarInt(buf: CompositeBuffer, offset: number): [number, number] {
    if (!buf.canReadBytes(offset, 1)) return [-1, offset];
    const first = buf.getUint8(offset);
    const len = first < 128 ? 1 : first < 192 ? 2 : first < 224 ? 3 : first < 240 ? 4 : 5;
    if (!buf.canReadBytes(offset, len)) return [-1, offset];

    switch (len) {
      case 1:
        return [first, offset + 1];
      case 2: {
        const b1 = buf.getUint8(offset + 1);
        return [(first & 0x3f) + 64 * b1, offset + 2];
      }
      case 3: {
        const b1 = buf.getUint8(offset + 1);
        const b2 = buf.getUint8(offset + 2);
        return [(first & 0x1f) + 32 * (b1 + 256 * b2), offset + 3];
      }
      case 4: {
        const b1 = buf.getUint8(offset + 1);
        const b2 = buf.getUint8(offset + 2);
        const b3 = buf.getUint8(offset + 3);
        return [(first & 0x0f) + 16 * (b1 + 256 * (b2 + 256 * b3)), offset + 4];
      }
      default: {
        const b0 = buf.getUint8(offset + 1);
        const b1 = buf.getUint8(offset + 2);
        const b2 = buf.getUint8(offset + 3);
        const b3 = buf.getUint8(offset + 4);
        return [(b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0, offset + 5];
      }
    }
  }

  public getSegmentInfo(): UmpSegmentState | undefined {
    return this.desiredHeaderId !== undefined ? this.partialSegments.get(this.desiredHeaderId) : undefined;
  }

  private decodePart<T>(part: Part, decoder: { decode(input: Uint8Array): T }): T | undefined {
    if (!part.data.chunks.length) return undefined;
    try {
      return decoder.decode(concatenateChunks(part.data.chunks));
    } catch {
      return undefined;
    }
  }

  private handlePart(part: Part): UmpProcessingResult | undefined {
    switch (part.type) {
      case UMPPartId.FORMAT_INITIALIZATION_METADATA: {
        const meta = this.decodePart(part, FormatInitializationMetadata);
        if (meta) this.formatInitMetadata.push(meta);
        return undefined;
      }
      case UMPPartId.NEXT_REQUEST_POLICY: {
        const nextRequestPolicy = this.decodePart(part, NextRequestPolicy);
        if (nextRequestPolicy) {
          this.requestMetadata.streamInfo = { ...this.requestMetadata.streamInfo, nextRequestPolicy };
        }
        return undefined;
      }
      case UMPPartId.SABR_ERROR: {
        const sabrError = this.decodePart(part, SabrError);
        this.requestMetadata.error = { sabrError };
        return this.completed ? undefined : { done: true };
      }
      case UMPPartId.SABR_REDIRECT: {
        const redirect = this.decodePart(part, SabrRedirect);
        if (redirect) {
          this.requestMetadata.streamInfo = { ...this.requestMetadata.streamInfo, redirect };
          if (!this.completed && this.requestMetadata.isUMP && !this.requestMetadata.isSABR) {
            return { done: true };
          }
        }
        return undefined;
      }
      case UMPPartId.SABR_CONTEXT_UPDATE: {
        const sabrContextUpdate = this.decodePart(part, SabrContextUpdate);
        if (sabrContextUpdate) {
          this.requestMetadata.streamInfo = { ...this.requestMetadata.streamInfo, sabrContextUpdate };
        }
        return undefined;
      }
      case UMPPartId.SABR_CONTEXT_SENDING_POLICY: {
        const sabrContextSendingPolicy = this.decodePart(part, SabrContextSendingPolicy);
        if (sabrContextSendingPolicy) {
          this.requestMetadata.streamInfo = { ...this.requestMetadata.streamInfo, sabrContextSendingPolicy };
        }
        return undefined;
      }
      case UMPPartId.SNACKBAR_MESSAGE: {
        const snackbarMessage = this.decodePart(part, SnackbarMessage);
        if (snackbarMessage) {
          this.requestMetadata.streamInfo = { ...this.requestMetadata.streamInfo, snackbarMessage };
        }
        return undefined;
      }
      case UMPPartId.STREAM_PROTECTION_STATUS: {
        const streamProtectionStatus = this.decodePart(part, StreamProtectionStatus);
        if (streamProtectionStatus) {
          this.requestMetadata.streamInfo = { ...this.requestMetadata.streamInfo, streamProtectionStatus };
          if (!this.completed && streamProtectionStatus.status === 3) {
            return { done: true };
          }
        }
        return undefined;
      }
      case UMPPartId.RELOAD_PLAYER_RESPONSE: {
        const reloadPlaybackContext = this.decodePart(part, ReloadPlaybackContext);
        if (reloadPlaybackContext) {
          this.requestMetadata.streamInfo = { ...this.requestMetadata.streamInfo, reloadPlaybackContext };
          if (!this.completed) return { done: true };
        }
        return undefined;
      }
      case UMPPartId.MEDIA_HEADER:
        return this.handleMediaHeader(part);
      case UMPPartId.MEDIA:
        return this.handleMedia(part);
      case UMPPartId.MEDIA_END:
        return this.handleMediaEnd(part);
      default:
        return undefined;
    }
  }

  private handleMediaHeader(part: Part): undefined {
    if (this.completed) return undefined;
    const mediaHeader = this.decodePart(part, MediaHeader);
    if (!mediaHeader || mediaHeader.headerId === undefined) return undefined;

    const targetFormatKey = FormatKeyUtils.fromFormat(this.requestMetadata.format);
    const segmentFormatKey = FormatKeyUtils.fromMediaHeader(mediaHeader);
    if (this.requestMetadata.isSABR && segmentFormatKey !== targetFormatKey) {
      return undefined;
    }

    const isInitSeg = Boolean(mediaHeader.isInitSeg);
    const matchesKind =
      !this.requestMetadata.isSABR ||
      this.requestMetadata.isInit === undefined ||
      isInitSeg === Boolean(this.requestMetadata.isInit);

    const segmentObj: UmpSegmentState = {
      headerId: mediaHeader.headerId,
      mediaHeader,
      bufferedChunks: [],
      lastChunkSize: 0,
    };

    if (matchesKind) {
      if (this.desiredHeaderId === undefined) {
        this.desiredHeaderId = mediaHeader.headerId;
      }
      if (this.desiredHeaderId === mediaHeader.headerId) {
        this.partialSegments.set(mediaHeader.headerId, segmentObj);
      }
    } else if (isInitSeg && !this.requestMetadata.isInit && this.cacheManager && this.requestMetadata.format) {
      // Cache unsolicited init headers that precede media segments without returning them as audio.
      this.partialSegments.set(mediaHeader.headerId, segmentObj);
    }
    return undefined;
  }

  private handleMedia(part: Part): undefined {
    if (this.completed || !part.data.canReadBytes(0, 1)) return undefined;
    const headerId = part.data.getUint8(0);
    const segment = this.partialSegments.get(headerId);
    if (!segment) return undefined;
    const buffer = part.data.split(1).remainingBuffer;
    segment.lastChunkSize = buffer.getLength();
    for (const chunk of buffer.chunks) {
      segment.bufferedChunks.push(chunk);
    }
    return undefined;
  }

  private handleMediaEnd(part: Part): UmpProcessingResult | undefined {
    if (this.completed || !part.data.canReadBytes(0, 1)) return undefined;
    const headerId = part.data.getUint8(0);
    const segment = this.partialSegments.get(headerId);
    if (!segment) return undefined;
    this.partialSegments.delete(headerId);

    if (segment.headerId !== this.desiredHeaderId) {
      if (segment.mediaHeader.isInitSeg && this.cacheManager && this.requestMetadata.format) {
        const initBytes = concatenateChunks(segment.bufferedChunks);
        this.cacheManager.setInitSegment(
          FormatKeyUtils.createSegmentCacheKey(segment.mediaHeader, this.requestMetadata.format),
          initBytes,
        );
      }
      return undefined;
    }

    const segmentData = concatenateChunks(segment.bufferedChunks);
    this.requestMetadata.streamInfo = {
      ...this.requestMetadata.streamInfo,
      formatInitMetadata: this.formatInitMetadata,
      mediaHeader: segment.mediaHeader,
    };

    if (this.requestMetadata.isInit && this.requestMetadata.byteRange && this.requestMetadata.format) {
      if (this.cacheManager) {
        this.cacheManager.setInitSegment(
          FormatKeyUtils.createSegmentCacheKey(segment.mediaHeader, this.requestMetadata.format),
          segmentData,
        );
      }
      return {
        data: segmentData.slice(this.requestMetadata.byteRange.start, this.requestMetadata.byteRange.end + 1),
        done: true,
      };
    }
    return {
      data: segmentData,
      done: true,
    };
  }
}

export class ShakaPlayerAdapter implements SabrPlayerAdapter {
  protected player: shaka.Player | null = null;
  private requestMetadataManager?: RequestMetadataManager;
  private cacheManager?: CacheManager;
  private abortControllers = new Set<AbortController>();
  private ownedUris = new Set<string>();
  private disposed = false;
  private disposePromise: Promise<never> = new Promise<never>(() => {});
  private disposeReject: ((reason?: unknown) => void) | null = null;

  private requestFilter?: (type: shaka.net.NetworkingEngine.RequestType, request: shaka.extern.Request, context?: shaka.extern.RequestContext) => Promise<void>;
  private responseFilter?: (type: shaka.net.NetworkingEngine.RequestType, response: shaka.extern.Response, context?: shaka.extern.RequestContext) => Promise<void>;

  private resetDisposeSignal(): void {
    this.disposed = false;
    this.disposePromise = new Promise<never>((_, reject) => {
      this.disposeReject = reject;
    });
    // Prevent unhandled rejections if dispose() fires while no interceptor is awaiting.
    this.disposePromise.catch(() => {});
  }

  private raceWithDispose<T>(
    promise: Promise<T> | T,
    uri: string,
    requestType: shaka.net.NetworkingEngine.RequestType,
  ): Promise<T> {
    const aborted = () =>
      new shaka.util.Error(
        shaka.util.Error.Severity.RECOVERABLE,
        shaka.util.Error.Category.NETWORK,
        shaka.util.Error.Code.OPERATION_ABORTED,
        uri,
        requestType,
      );
    if (this.disposed) return Promise.reject(aborted());
    return Promise.race([
      Promise.resolve(promise),
      this.disposePromise.catch(() => {
        throw aborted();
      }),
    ]);
  }

  public ownsRequestUri(uri: string): boolean {
    // Only match URIs rewritten by this adapter so concurrent dual-deck rn=0 requests never collide.
    return this.ownedUris.has(uri);
  }

  public initialize(
    player: shaka.Player,
    requestMetadataManager: RequestMetadataManager,
    cacheManager: CacheManager
  ): void {
    this.player = player;
    this.requestMetadataManager = requestMetadataManager;
    this.cacheManager = cacheManager;

    if (!shaka.net.HttpFetchPlugin.isSupported())
      throw new Error('The Fetch API is not supported in this browser.');

    this.resetDisposeSignal();
    activeAdapters.add(this);
    ensureSchemeRouterRegistered();
  }

  public parseRequest(
    uri: string,
    request: shaka.extern.Request,
    requestType: shaka.net.NetworkingEngine.RequestType,
    progressUpdated: shaka.extern.ProgressUpdated,
    headersReceived: shaka.extern.HeadersReceived,
    config: shaka.extern.SchemePluginConfig
  ): shaka.extern.IAbortableOperation<shaka.extern.Response> {
    const headers = new Headers();
    asMap(request.headers).forEach((value, key) => {
      headers.append(key as string, value);
    });

    const controller = new AbortController();
    this.abortControllers.add(controller);

    const init: RequestInit = {
      body: request.body as any || undefined,
      headers,
      method: request.method,
      signal: controller.signal,
      credentials: request.allowCrossSiteCredentials ? 'include' : undefined
    };

    const abortStatus = { canceled: false, timedOut: false };

    const minBytes = config.minBytesForProgressEvents || 0;

    const pendingRequest = this.request(uri, request, requestType, init, controller, abortStatus, progressUpdated, headersReceived, minBytes);

    const operation = new shaka.util.AbortableOperation(
      pendingRequest,
      () => {
        abortStatus.canceled = true;
        controller.abort();
        return Promise.resolve();
      }
    );

    const timeoutMs = request.retryParameters.timeout;
    if (timeoutMs) {
      const timer = new shaka.util.Timer(() => {
        abortStatus.timedOut = true;
        controller.abort();
        console.warn('[ShakaPlayerAdapter]', 'Request aborted due to timeout:', uri, requestType);
      });
      timer.tickAfter(timeoutMs / 1000);
      operation.finally(() => timer.stop());
    }

    operation.finally(() => {
      this.abortControllers.delete(controller);
    });

    return operation;
  }

  private async handleCachedRequest(
    requestMetadata: SabrRequestMetadata,
    uri: string,
    request: shaka.extern.Request,
    progressUpdated: shaka.extern.ProgressUpdated,
    headersReceived: shaka.extern.HeadersReceived,
    requestType: shaka.net.NetworkingEngine.RequestType
  ): Promise<shaka.extern.Response | null> {
    if (!requestMetadata.byteRange || !this.cacheManager) {
      return null;
    }

    const segmentKey = FormatKeyUtils.createSegmentCacheKeyFromMetadata(requestMetadata);

    let arrayBuffer = (
      requestMetadata.isInit ?
        this.cacheManager.getInitSegment(segmentKey) :
        this.cacheManager.getSegment(segmentKey)
    )?.buffer as ArrayBuffer;

    if (!arrayBuffer) {
      return null;
    }

    if (requestMetadata.isInit) {
      arrayBuffer = arrayBuffer.slice(
        requestMetadata.byteRange.start,
        requestMetadata.byteRange.end + 1
      );
    }

    const headers = {
      'content-type': requestMetadata.format?.mimeType?.split(';')[0] || '',
      'content-length': arrayBuffer.byteLength.toString(),
      'x-shaka-from-cache': 'true'
    };

    headersReceived(headers);
    progressUpdated(0, arrayBuffer.byteLength, 0);

    return makeResponse(headers, arrayBuffer, 200, uri, uri, request, requestType);
  }

  private async handleUmpResponse(
    response: Response,
    requestMetadata: SabrRequestMetadata,
    uri: string,
    request: shaka.extern.Request,
    requestType: shaka.net.NetworkingEngine.RequestType,
    progressUpdated: shaka.extern.ProgressUpdated,
    abortController: AbortController,
    minBytes: number
  ): Promise<shaka.extern.Response> {
    let lastTime = Date.now();

    const sabrUmpReader = new SafeSabrUmpProcessor(requestMetadata, this.cacheManager);

    const shouldReturnEmptyResponse = () => {
      const ctxUpdate = requestMetadata.streamInfo?.sabrContextUpdate;
      const hasUsableContextUpdate = Boolean(
        ctxUpdate && ctxUpdate.type !== undefined && ctxUpdate.value?.length,
      );
      return Boolean(
        requestMetadata.isSABR &&
          (requestMetadata.streamInfo?.redirect?.url ||
            hasUsableContextUpdate ||
            requestMetadata.streamInfo?.reloadPlaybackContext),
      );
    };

    const createEmptyOrProtectionError = (): shaka.util.Error => {
      const protectionStatus = requestMetadata.streamInfo?.streamProtectionStatus?.status;
      if (requestMetadata.error || protectionStatus === 3) {
        return createRecoverableError('Server streaming error', requestMetadata);
      }
      if (protectionStatus === 2) {
        return createRecoverableError('Stream attestation required', requestMetadata);
      }
      return createRecoverableError('Empty response with no redirect information', requestMetadata);
    };

    const checkResultIntegrity = (result: UmpProcessingResult) => {
      if (!result.data && !shouldReturnEmptyResponse()) {
        const protectionStatus = requestMetadata.streamInfo?.streamProtectionStatus?.status;
        if (requestMetadata.error || protectionStatus === 3) {
          throw createRecoverableError('Server streaming error', requestMetadata);
        }
        if (protectionStatus === 2) {
          throw createRecoverableError('Stream attestation required', requestMetadata);
        }
      }
    };

    // Fetch returning a ReadableStream response body is not currently
    // supported by all browsers.
    // Browser compatibility:
    // https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API
    // If it is not supported, returning the whole segment when
    // it's ready (as xhr)
    if (!response.body) {
      const arrayBuffer = await response.arrayBuffer();
      const currentTime = Date.now();

      progressUpdated(currentTime - lastTime, arrayBuffer.byteLength, 0);

      const result = sabrUmpReader.processChunk(new Uint8Array(arrayBuffer));

      if (result) {
        checkResultIntegrity(result);
        return this.createShakaResponse({ uri, request, requestType, response, arrayBuffer: result.data });
      }

      if (shouldReturnEmptyResponse()) {
        return this.createShakaResponse({ uri, request, requestType, response, arrayBuffer: undefined });
      }

      throw createEmptyOrProtectionError();
    } else {
      const reader = response.body.getReader();

      let loaded = 0;
      let lastLoaded = 0;
      let contentLength;

      while (!abortController.signal.aborted) {
        let readObj;
        try {
          readObj = await reader.read();
        } catch {
          // If we abort the request while reading, we'll get an error here. Just ignore it.
          break;
        }

        const { value, done } = readObj;

        if (done) {
          // If we got here, we read the whole response but there was no segment data; it means we must follow a 
          // redirect, or handle protocol updates.
          if (shouldReturnEmptyResponse()) {
            return this.createShakaResponse({ uri, request, requestType, response, arrayBuffer: undefined });
          }
          throw createEmptyOrProtectionError();
        }

        if (!value) continue;

        const result = sabrUmpReader.processChunk(value);

        const segmentInfo = sabrUmpReader.getSegmentInfo();

        if (segmentInfo) {
          if (!contentLength) {
            contentLength = segmentInfo.mediaHeader.contentLength;
          }

          loaded += segmentInfo.lastChunkSize || 0;
          segmentInfo.lastChunkSize = 0;
        }

        const currentTime = Date.now();
        const chunkSize = loaded - lastLoaded;

        // If the time between last time and this time we got
        // progress event is long enough, or if a whole segment
        // is downloaded, call progressUpdated().
        if ((currentTime - lastTime > 100 && chunkSize >= minBytes) || result) {
          // If we have a result, check its integrity before attempting anything.
          if (result) checkResultIntegrity(result);
          if (contentLength) {
            const numBytesRemaining = result ? 0 : parseInt(contentLength) - loaded;
            try {
              progressUpdated(currentTime - lastTime, chunkSize, numBytesRemaining);
            } catch { /** no-op */
            } finally {
              lastLoaded = loaded;
              lastTime = currentTime;
            }
          }
        }

        if (result) {
          abortController.abort();
          return this.createShakaResponse({ uri, request, requestType, response, arrayBuffer: result.data });
        }
      }

      // Unreachable if the loop is aborted correctly.
      throw createRecoverableError('UMP stream processing was aborted but did not produce a result.', requestMetadata);
    }
  }

  private async request(
    uri: string,
    request: shaka.extern.Request,
    requestType: shaka.net.NetworkingEngine.RequestType,
    init: RequestInit,
    abortController: AbortController,
    abortStatus: { canceled: boolean; timedOut: boolean },
    progressUpdated: shaka.extern.ProgressUpdated,
    headersReceived: shaka.extern.HeadersReceived,
    minBytes: number
  ): Promise<shaka.extern.Response> {
    try {
      const requestMetadata = this.requestMetadataManager?.getRequestMetadata(uri);

      // Check the cache first.
      if (requestMetadata) {
        const cachedResponse = await this.handleCachedRequest(requestMetadata, uri, request, progressUpdated, headersReceived, requestType);
        if (cachedResponse) {
          return cachedResponse;
        }
      }


      const response = await fetch(proxyUrl(uri), init);
      headersReceived(headersToGenericObject(response.headers));
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();

      if (requestMetadata && init.method !== 'HEAD' && response.ok && contentType.includes('application/vnd.yt-ump')) {
        return await this.handleUmpResponse(response, requestMetadata, uri, request, requestType, progressUpdated, abortController, minBytes);
      }

      // Handle other requests normally.
      const lastTime = Date.now();

      const arrayBuffer = await response.arrayBuffer();
      const currentTime = Date.now();

      progressUpdated(currentTime - lastTime, arrayBuffer.byteLength, 0);

      return this.createShakaResponse({
        uri,
        request,
        requestType,
        response,
        arrayBuffer
      });
    } catch (error) {
      if (abortStatus.canceled) {
        throw new shaka.util.Error(
          shaka.util.Error.Severity.RECOVERABLE,
          shaka.util.Error.Category.NETWORK,
          shaka.util.Error.Code.OPERATION_ABORTED,
          uri, requestType
        );
      } else if (abortStatus.timedOut) {
        throw new shaka.util.Error(
          shaka.util.Error.Severity.RECOVERABLE,
          shaka.util.Error.Category.NETWORK,
          shaka.util.Error.Code.TIMEOUT,
          uri, requestType
        );
      }
      if (error instanceof shaka.util.Error) {
        throw error;
      }
      throw new shaka.util.Error(
        shaka.util.Error.Severity.RECOVERABLE,
        shaka.util.Error.Category.NETWORK,
        shaka.util.Error.Code.HTTP_ERROR,
        uri, error, requestType
      );
    } finally {
      this.ownedUris.delete(uri);
    }
  }

  public checkPlayerStatus(): asserts this is ({ player: shaka.Player } & this) {
    if (!this.player) {
      throw new Error('Player not initialized');
    }
  }

  public getPlayerTime() {
    this.checkPlayerStatus();
    return this.player.getMediaElement()?.currentTime || 0;
  }

  public getPlaybackRate() {
    this.checkPlayerStatus();
    return this.player.getPlaybackRate();
  }

  public getBandwidthEstimate() {
    this.checkPlayerStatus();
    return this.player.getStats().estimatedBandwidth;
  }

  public getActiveTrackFormats(activeFormat: SabrFormat, sabrFormats: SabrFormat[]): {
    videoFormat?: SabrFormat;
    audioFormat?: SabrFormat
  } {
    this.checkPlayerStatus();

    const activeVariant = this.player.getVariantTracks().find((track) =>
      FormatKeyUtils.getUniqueFormatId(activeFormat) === (activeFormat.width ? track.originalVideoId : track.originalAudioId)
    );

    if (!activeVariant) {
      return { videoFormat: undefined, audioFormat: undefined };
    }

    const formatMap = new Map(sabrFormats.map((format) => [ FormatKeyUtils.getUniqueFormatId(format), format ]));

    return {
      videoFormat: activeVariant.originalVideoId ? formatMap.get(activeVariant.originalVideoId) : undefined,
      audioFormat: activeVariant.originalAudioId ? formatMap.get(activeVariant.originalAudioId) : undefined
    };
  }

  public registerRequestInterceptor(interceptor: RequestFilter): void {
    this.checkPlayerStatus();

    const networkingEngine = this.player.getNetworkingEngine();
    if (!networkingEngine)
      return;

    this.requestFilter = async (type, request, context) => {
      if (type !== shaka.net.NetworkingEngine.RequestType.SEGMENT || !isGoogleVideoURL(request.uris[0]!)) return;

      const modifiedRequest = await this.raceWithDispose(
        interceptor({
          headers: request.headers,
          url: request.uris[0]!,
          method: request.method,
          segment: {
            getStartTime: () => context?.segment?.getStartTime() ?? null,
            isInit: () => !context?.segment
          },
          body: request.body
        }),
        request.uris[0]!,
        type,
      );

      if (modifiedRequest) {
        request.uris = modifiedRequest.url ? [ modifiedRequest.url ] : request.uris;
        request.method = modifiedRequest.method || request.method;
        request.headers = modifiedRequest.headers || request.headers;
        request.body = modifiedRequest.body || request.body;
        if (request.uris[0]) {
          this.ownedUris.add(request.uris[0]);
        }
      }
    };

    networkingEngine.registerRequestFilter(this.requestFilter);
  }

  public registerResponseInterceptor(interceptor: ResponseFilter): void {
    this.checkPlayerStatus();
    const networkingEngine = this.player.getNetworkingEngine();
    if (!networkingEngine) return;

    this.responseFilter = async (type, response, context) => {
      if (
        type !== shaka.net.NetworkingEngine.RequestType.SEGMENT ||
        (!isGoogleVideoURL(response.uri) && !isGoogleVideoURL(response.originalUri))
      ) return;

      const modifiedResponse = await this.raceWithDispose(
        interceptor({
          url: response.originalRequest.uris[0]!,
          method: response.originalRequest.method,
          headers: response.headers,
          data: response.data,
          makeRequest: async (url: string, headers: Record<string, string>) => {
            const retryParameters = this.player!.getConfiguration().streaming.retryParameters;
            const redirectRequest = shaka.net.NetworkingEngine.makeRequest([ url ], retryParameters);
            Object.assign(redirectRequest.headers, headers);

            const requestOperation = networkingEngine.request(type, redirectRequest, context);
            const redirectResponse = await requestOperation.promise;

            return {
              url: redirectResponse.uri,
              method: redirectResponse.originalRequest.method,
              headers: redirectResponse.headers,
              data: redirectResponse.data
            };
          }
        }),
        response.originalRequest.uris[0]!,
        type,
      );

      if (modifiedResponse) {
        response.data = modifiedResponse.data ?? response.data;
        Object.assign(response.headers, modifiedResponse.headers);
      }
    };

    networkingEngine.registerResponseFilter(this.responseFilter);
  }

  public createShakaResponse(args: ShakaResponseArgs): shaka.extern.Response {
    const upstreamUrl = resolveUpstreamResponseUri(args.uri, args.response.url);
    return makeResponse(
      headersToGenericObject(args.response.headers),
      args.arrayBuffer as any || new ArrayBuffer(0),
      args.response.status,
      args.uri,
      upstreamUrl,
      args.request,
      args.requestType
    );
  }

  public dispose(): void {
    this.disposed = true;
    const reject = this.disposeReject;
    this.disposeReject = null;
    reject?.(new Error('ShakaPlayerAdapter disposed'));
    activeAdapters.delete(this);
    this.ownedUris.clear();
    for (const controller of this.abortControllers) {
      controller.abort();
    }
    this.abortControllers.clear();

    if (this.player) {
      const networkingEngine = this.player.getNetworkingEngine();

      if (networkingEngine && this.requestFilter && this.responseFilter) {
        networkingEngine.unregisterRequestFilter(this.requestFilter);
        networkingEngine.unregisterResponseFilter(this.responseFilter);
      }

      this.player = null;
    }
  }
}