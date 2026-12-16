import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,24}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LEN = 8;

interface ProfileRow {
  user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ error: message }, status);
}

function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  if (!domain) return "your email";
  const prefix = local.length <= 1 ? "*" : `${local[0]}${"*".repeat(Math.min(Math.max(local.length - 1, 2), 4))}`;
  return `${prefix}@${domain}`;
}

function formatSession(session: {
  access_token: string;
  refresh_token: string;
  expires_at?: number | null;
}) {
  return {
    accessToken: session.access_token,
    refreshToken: session.refresh_token,
    expiresAt: session.expires_at ?? Math.floor(Date.now() / 1000) + 3600,
  };
}

function formatProfile(profile: ProfileRow, email: string) {
  return {
    userId: profile.user_id,
    username: profile.username,
    email,
    displayName: profile.display_name || profile.username,
    avatarUrl: profile.avatar_url ?? null,
  };
}

function createClients(): {
  adminClient: SupabaseClient;
  createAuthClient: () => SupabaseClient;
} {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const anonKey =
    Deno.env.get("SUPABASE_ANON_KEY") ??
    Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ??
    "";

  if (!supabaseUrl || !serviceRoleKey || !anonKey) {
    throw new Error("Supabase environment keys are not configured on bitchord-auth.");
  }

  const clientOpts = {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  };

  return {
    adminClient: createClient(supabaseUrl, serviceRoleKey, clientOpts),
    createAuthClient: () => createClient(supabaseUrl, anonKey, clientOpts),
  };
}

async function resolveEmailByIdentifier(
  adminClient: SupabaseClient,
  rawIdentifier: string,
): Promise<{ email: string; profile: ProfileRow | null } | null> {
  const identifier = rawIdentifier.trim();
  if (!identifier) return null;

  if (identifier.includes("@")) {
    const normalizedEmail = identifier.toLowerCase();
    if (!EMAIL_RE.test(normalizedEmail)) return null;
    return { email: normalizedEmail, profile: null };
  }

  const normalizedUsername = identifier.toLowerCase();
  if (!USERNAME_RE.test(identifier)) return null;

  const { data: profile, error: profileErr } = await adminClient
    .from("profiles")
    .select("user_id, username, display_name, avatar_url")
    .eq("username_lower", normalizedUsername)
    .maybeSingle();

  if (profileErr || !profile) return null;

  const { data: userRes, error: userErr } = await adminClient.auth.admin.getUserById(
    profile.user_id,
  );
  if (userErr || !userRes?.user?.email) return null;

  return {
    email: userRes.user.email.toLowerCase(),
    profile: profile as ProfileRow,
  };
}

async function ensureProfileForUser(
  adminClient: SupabaseClient,
  user: { id: string; email?: string; user_metadata?: Record<string, unknown> },
  preloaded: ProfileRow | null,
): Promise<ProfileRow> {
  if (preloaded) return preloaded;

  const { data: existing } = await adminClient
    .from("profiles")
    .select("user_id, username, display_name, avatar_url")
    .eq("user_id", user.id)
    .maybeSingle();

  if (existing) return existing as ProfileRow;

  const rawMetaUsername = typeof user.user_metadata?.username === "string"
    ? user.user_metadata.username.trim()
    : "";
  const fallbackBase = (rawMetaUsername || (user.email ?? "listener").split("@")[0] || "listener")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 18);
  const candidate = USERNAME_RE.test(fallbackBase)
    ? fallbackBase
    : `user_${user.id.slice(0, 8)}`;

  const { data: inserted } = await adminClient
    .from("profiles")
    .insert({
      user_id: user.id,
      username: candidate,
      display_name: candidate,
    })
    .select("user_id, username, display_name, avatar_url")
    .single();

  return (inserted as ProfileRow | null) ?? {
    user_id: user.id,
    username: candidate,
    display_name: candidate,
    avatar_url: null,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return errorResponse("Method not allowed.", 405);
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return errorResponse("Invalid JSON request body.", 400);
  }

  const action = typeof body.action === "string" ? body.action : "";
  const { adminClient, createAuthClient } = createClients();

  if (action === "check-username") {
    const username = typeof body.username === "string" ? body.username.trim() : "";
    if (!USERNAME_RE.test(username)) {
      return errorResponse(
        "Username must be 3 to 24 characters using letters, numbers, '.', '_', or '-'.",
        400,
      );
    }
    const normalized = username.toLowerCase();
    const { data, error } = await adminClient
      .from("profiles")
      .select("user_id")
      .eq("username_lower", normalized)
      .maybeSingle();
    if (error) {
      return errorResponse("Could not check username availability right now.", 500);
    }
    return jsonResponse({ available: !data, normalized });
  }

  if (action === "register") {
    const emailRaw = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const displayName =
      typeof body.displayName === "string" && body.displayName.trim()
        ? body.displayName.trim().slice(0, 48)
        : username;

    if (!EMAIL_RE.test(emailRaw)) {
      return errorResponse("Enter a valid email address.", 400);
    }
    if (!USERNAME_RE.test(username)) {
      return errorResponse(
        "Username must be 3 to 24 characters using letters, numbers, '.', '_', or '-'.",
        400,
      );
    }
    if (password.length < MIN_PASSWORD_LEN) {
      return errorResponse("Password must be at least 8 characters.", 400);
    }

    const { data: existingUsername } = await adminClient
      .from("profiles")
      .select("user_id")
      .eq("username_lower", username.toLowerCase())
      .maybeSingle();
    if (existingUsername) {
      return errorResponse("That username is already taken.", 409);
    }

    const { data: created, error: createErr } = await adminClient.auth.admin.createUser({
      email: emailRaw,
      password,
      email_confirm: true,
      user_metadata: {
        username,
        display_name: displayName,
      },
    });

    if (createErr || !created.user) {
      const msg = (createErr?.message ?? "").toLowerCase();
      if (msg.includes("already") || msg.includes("registered") || msg.includes("exists")) {
        return errorResponse("An account with this email already exists.", 409);
      }
      return errorResponse(createErr?.message ?? "Could not create account.", 400);
    }

    const { data: profile, error: profileErr } = await adminClient
      .from("profiles")
      .insert({
        user_id: created.user.id,
        username,
        display_name: displayName,
      })
      .select("user_id, username, display_name, avatar_url")
      .single();

    if (profileErr || !profile) {
      // Avoid leaving an orphaned auth user when username insertion races or fails.
      await adminClient.auth.admin.deleteUser(created.user.id);
      if (profileErr?.code === "23505") {
        return errorResponse("That username is already taken.", 409);
      }
      return errorResponse("Could not save profile details.", 500);
    }

    const authClient = createAuthClient();
    const { data: signInData, error: signInErr } = await authClient.auth.signInWithPassword({
      email: emailRaw,
      password,
    });

    if (signInErr || !signInData.session) {
      return errorResponse("Account created, please sign in manually.", 500);
    }

    return jsonResponse({
      session: formatSession(signInData.session),
      profile: formatProfile(profile as ProfileRow, emailRaw),
    });
  }

  if (action === "login") {
    const identifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";

    if (!identifier || !password) {
      return errorResponse("Enter both your username or email and password.", 400);
    }

    const resolved = await resolveEmailByIdentifier(adminClient, identifier);
    if (!resolved) {
      return errorResponse("Invalid username/email or password.", 401);
    }

    const authClient = createAuthClient();
    const { data: signInData, error: signInErr } = await authClient.auth.signInWithPassword({
      email: resolved.email,
      password,
    });

    if (signInErr || !signInData.session || !signInData.user) {
      return errorResponse("Invalid username/email or password.", 401);
    }

    const profile = await ensureProfileForUser(adminClient, signInData.user, resolved.profile);
    return jsonResponse({
      session: formatSession(signInData.session),
      profile: formatProfile(profile, resolved.email),
    });
  }

  if (action === "request-password-reset") {
    const identifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
    if (!identifier) {
      return errorResponse("Enter the email address or username for your account.", 400);
    }

    const resolved = await resolveEmailByIdentifier(adminClient, identifier);
    if (!resolved) {
      // Accept email-shaped lookups uniformly without disclosing whether an email exists.
      return jsonResponse({
        ok: true,
        maskedEmail: identifier.includes("@") ? maskEmail(identifier.toLowerCase()) : null,
      });
    }

    const authClient = createAuthClient();
    const { error: resetErr } = await authClient.auth.resetPasswordForEmail(resolved.email);
    if (resetErr) {
      const status = (resetErr as { status?: number }).status === 429 ? 429 : 400;
      return errorResponse(resetErr.message || "Could not send password reset code.", status);
    }

    return jsonResponse({
      ok: true,
      maskedEmail: maskEmail(resolved.email),
    });
  }

  if (action === "verify-password-reset") {
    const identifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
    const rawToken = typeof body.token === "string" ? body.token : "";
    const token = rawToken.replace(/\D/g, "");
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";

    if (!identifier) {
      return errorResponse("Enter your email address or username first.", 400);
    }
    if (!/^\d{6}$/.test(token)) {
      return errorResponse("Enter the full 6-digit numeric code from your email.", 400);
    }
    if (newPassword.length < MIN_PASSWORD_LEN) {
      return errorResponse("New password must be at least 8 characters.", 400);
    }

    const resolved = await resolveEmailByIdentifier(adminClient, identifier);
    if (!resolved) {
      return errorResponse("Invalid or expired 6-digit code.", 400);
    }

    const authClient = createAuthClient();
    const { data: verifyData, error: verifyErr } = await authClient.auth.verifyOtp({
      email: resolved.email,
      token,
      type: "recovery",
    });

    if (verifyErr || !verifyData.user) {
      return errorResponse("Invalid or expired 6-digit code.", 400);
    }

    const { error: updateErr } = await adminClient.auth.admin.updateUserById(verifyData.user.id, {
      password: newPassword,
    });
    if (updateErr) {
      return errorResponse(updateErr.message || "Could not update password.", 400);
    }

    const freshClient = createAuthClient();
    const { data: signInData, error: signInErr } = await freshClient.auth.signInWithPassword({
      email: resolved.email,
      password: newPassword,
    });
    if (signInErr || !signInData.session || !signInData.user) {
      return errorResponse("Password updated, but automatic sign-in failed. Please sign in manually.", 500);
    }

    const profile = await ensureProfileForUser(adminClient, signInData.user, resolved.profile);
    return jsonResponse({
      session: formatSession(signInData.session),
      profile: formatProfile(profile, resolved.email),
    });
  }

  return errorResponse("Unsupported auth action.", 400);
});
