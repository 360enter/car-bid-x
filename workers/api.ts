export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  VEHICLE_IMAGES: R2Bucket;
  ENVIRONMENT: string;
  PUBLIC_SITE_URL: string;
  DISCORD_WEBHOOK_URL?: string;
}

type JsonBody = Record<string, unknown>;
type Role = "customer" | "admin";
type UserStatus = "pending" | "active" | "suspended" | "rejected";
type AuthResult = { user: any } | { error: Response };

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Credentials": "true",
  "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-CSRF-Token"
};

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders,
      ...init.headers
    }
  });

const id = () => crypto.randomUUID();

const sessionCookie = (token: string, maxAge = 60 * 60 * 24 * 7) =>
  `velox_session=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

const adminSessionCookie = (token: string, maxAge = 60 * 60 * 8) =>
  `velox_admin_session=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;

async function sha256(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function tokenFrom(request: Request) {
  const authorization = request.headers.get("Authorization");
  if (authorization?.startsWith("Bearer ")) return authorization.slice(7);
  const cookie = request.headers.get("Cookie") || "";
  return cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("velox_session="))?.split("=")[1] || "";
}

function adminTokenFrom(request: Request) {
  const authorization = request.headers.get("Authorization");
  if (authorization?.startsWith("AdminBearer ")) return authorization.slice(12);
  const cookie = request.headers.get("Cookie") || "";
  return cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("velox_admin_session="))?.split("=")[1] || "";
}

async function createSession(env: Env, user: any) {
  const token = id() + "." + id();
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24 * 7).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token, user_id, role, status, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(token, user.id, user.role, user.status, expiresAt)
    .run();
  return { token, expiresAt };
}

async function createAdminSession(env: Env, user: any) {
  const token = id() + "." + id();
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 8).toISOString();
  await env.DB.prepare("INSERT INTO admin_sessions (token, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(token, user.id, expiresAt)
    .run();
  return { token, expiresAt };
}

async function currentAdmin(request: Request, env: Env) {
  const token = adminTokenFrom(request);
  if (!token) return null;
  const row = await env.DB.prepare(`
    SELECT u.id, u.email, u.phone, u.full_name, u.country, u.role, u.status, u.verification_status, s.token, s.expires_at
    FROM admin_sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > CURRENT_TIMESTAMP
  `).bind(token).first<any>();
  if (!row || row.role !== "admin" || row.status !== "active") return null;
  return row;
}

async function currentUser(request: Request, env: Env) {
  const token = tokenFrom(request);
  if (!token) return null;
  const row = await env.DB.prepare(`
    SELECT u.id, u.email, u.phone, u.full_name, u.country, u.role, u.status, u.verification_status, s.token, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > CURRENT_TIMESTAMP
  `).bind(token).first<any>();
  if (!row) return null;
  console.log("AUTH: /auth/me DB user fetched", { userId: row.id, role: row.role, status: row.status });
  return row;
}

async function requireRole(request: Request, env: Env, roles: Role[]): Promise<AuthResult> {
  const user = await currentUser(request, env);
  if (!user) return { error: json({ error: "Authentication required." }, { status: 401 }) };
  console.log("ROUTING: route access attempt", { userId: user.id, routeRoles: roles, role: user.role, status: user.status });
  if (user.status !== "active") return { error: json({ error: "Account is not active.", status: user.status }, { status: 403 }) };
  if (!roles.includes(user.role)) {
    console.log("ROUTING: role check result", { allowed: false, userId: user.id, role: user.role, required: roles });
    return { error: json({ error: "Insufficient permissions." }, { status: 403 }) };
  }
  console.log("ROUTING: role check result", { allowed: true, userId: user.id, role: user.role });
  return { user };
}

async function requireAdmin(request: Request, env: Env): Promise<AuthResult> {
  const user = await currentAdmin(request, env);
  if (!user) return { error: json({ error: "Secure admin authentication required." }, { status: 401 }) };
  console.log("ROUTING: admin route access attempt", { userId: user.id, role: user.role, status: user.status });
  return { user };
}

function publicUser(user: any) {
  return {
    id: user.id,
    email: user.email,
    phone: user.phone,
    fullName: user.full_name,
    country: user.country,
    role: user.role,
    status: user.status,
    verificationStatus: user.verification_status,
    createdAt: user.created_at
  };
}

async function rateLimit(request: Request, env: Env) {
  const ip = request.headers.get("CF-Connecting-IP") || "anonymous";
  const key = `rate:${ip}:${Math.floor(Date.now() / 60000)}`;
  const current = Number((await env.CACHE.get(key)) || "0");
  if (current > 180) return false;
  await env.CACHE.put(key, String(current + 1), { expirationTtl: 90 });
  return true;
}

async function parseJson(request: Request): Promise<JsonBody> {
  try {
    return (await request.json()) as JsonBody;
  } catch {
    return {};
  }
}

async function vehicles(request: Request, env: Env) {
  const url = new URL(request.url);
  const q = `%${url.searchParams.get("q") || ""}%`;
  const make = url.searchParams.get("make");
  const damage = url.searchParams.get("damage");
  const limit = Math.min(Number(url.searchParams.get("limit") || 24), 100);
  const offset = Math.max(Number(url.searchParams.get("offset") || 0), 0);

  const filters = ["v.status IN ('active','scheduled','sold')", "(v.title LIKE ? OR v.vin LIKE ? OR v.lot_number LIKE ?)"];
  const values: unknown[] = [q, q, q];
  if (make) {
    filters.push("v.make = ?");
    values.push(make);
  }
  if (damage) {
    filters.push("v.primary_damage = ?");
    values.push(damage);
  }

  const sql = `
    SELECT v.*, a.id as auction_id, a.status as auction_status, a.current_bid_cents, a.buy_now_cents, a.end_at,
      s.engine, s.transmission, s.fuel_type, s.drivetrain, s.body_style,
      (SELECT cdn_url FROM images WHERE vehicle_id = v.id ORDER BY sort_order LIMIT 1) as hero_image
    FROM vehicles v
    LEFT JOIN auctions a ON a.vehicle_id = v.id
    LEFT JOIN vehicle_specs s ON s.vehicle_id = v.id
    WHERE ${filters.join(" AND ")}
    ORDER BY v.is_featured DESC, a.end_at ASC
    LIMIT ? OFFSET ?`;

  const result = await env.DB.prepare(sql).bind(...values, limit, offset).all();
  return json({ data: result.results, pagination: { limit, offset } });
}

async function placeBid(request: Request, env: Env) {
  const auth = await requireRole(request, env, ["customer", "admin"]);
  if ("error" in auth) return auth.error;
  const body = await parseJson(request);
  const auctionId = String(body.auctionId || "");
  const userId = auth.user.id;
  const amount = Number(body.amountCents || 0);
  const maxBid = Number(body.maxBidCents || amount);

  if (!auctionId || !userId || amount <= 0) return json({ error: "Invalid bid payload." }, { status: 422 });

  const auction = await env.DB.prepare("SELECT * FROM auctions WHERE id = ?").bind(auctionId).first<any>();
  if (!auction || auction.status !== "live") return json({ error: "Auction is not accepting bids." }, { status: 409 });
  if (amount < Number(auction.current_bid_cents) + Number(auction.bid_increment_cents)) {
    return json({ error: "Bid must meet the current increment." }, { status: 409 });
  }

  const now = Date.now();
  const endAt = new Date(auction.end_at).getTime();
  const extend = endAt - now < Number(auction.anti_snipe_window_seconds) * 1000;
  const newEnd = extend ? new Date(endAt + Number(auction.anti_snipe_extension_seconds) * 1000).toISOString() : auction.end_at;

  await env.DB.batch([
    env.DB.prepare("INSERT INTO bids (id, auction_id, user_id, amount_cents, max_bid_cents) VALUES (?, ?, ?, ?, ?)").bind(id(), auctionId, userId, amount, maxBid),
    env.DB.prepare("UPDATE auctions SET current_bid_cents = ?, reserve_met = CASE WHEN reserve_cents IS NOT NULL AND ? >= reserve_cents THEN 1 ELSE reserve_met END, end_at = ? WHERE id = ?").bind(amount, amount, newEnd, auctionId)
  ]);

  await env.CACHE.put(`auction:${auctionId}:lastBid`, JSON.stringify({ amountCents: amount, endAt: newEnd, at: new Date().toISOString() }), { expirationTtl: 3600 });
  return json({ ok: true, auctionId, currentBidCents: amount, endAt: newEnd, extended: extend });
}

async function signup(request: Request, env: Env) {
  const body = await parseJson(request);
  const email = String(body.email || "").trim().toLowerCase();
  const phone = String(body.phone || "").trim();
  const fullName = String(body.fullName || "").trim();
  const country = String(body.country || "US").trim();
  const password = String(body.password || "");
  console.log("AUTH: signup attempt", { email, country });
  if (!email.includes("@") || password.length < 8 || fullName.length < 2) {
    return json({ error: "Email, full name, and an 8+ character password are required." }, { status: 422 });
  }

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return json({ error: "An account already exists for this email." }, { status: 409 });

  const role: Role = "customer";
  const status: UserStatus = "pending";
  const userId = id();
  await env.DB.prepare(`
    INSERT INTO users (id, email, phone, password_hash, full_name, country, role, status, verification_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(userId, email, phone, await sha256(password), fullName, country, role, status, "pending_verification").run();

  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<any>();
  await env.DB.prepare("INSERT OR IGNORE INTO escrow_wallets (user_id) VALUES (?)").bind(userId).run();
  await sendDiscordRegistration(env, publicUser(user));
  console.log("AUTH: signup DB user created", { userId, role: user.role, status: user.status });
  return json({ ok: true, user: publicUser(user), message: "Registration successful. Awaiting admin approval." }, { status: 201 });
}

async function sendDiscordRegistration(env: Env, user: ReturnType<typeof publicUser>) {
  if (!env.DISCORD_WEBHOOK_URL) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  try {
    await fetch(env.DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "New user registered",
        embeds: [{
          title: "New customer registration",
          color: 16085846,
          fields: [
            { name: "Full name", value: user.fullName || "Not supplied", inline: true },
            { name: "Email", value: user.email || "Not supplied", inline: true },
            { name: "Phone", value: user.phone || "Not supplied", inline: true },
            { name: "Country", value: user.country || "Not supplied", inline: true },
            { name: "Status", value: user.status, inline: true },
            { name: "Timestamp", value: new Date().toISOString(), inline: false }
          ]
        }]
      }),
      signal: controller.signal
    });
  } catch (error) {
    console.log("AUTH: Discord registration alert failed", { error: String(error) });
  } finally {
    clearTimeout(timeout);
  }
}

async function login(request: Request, env: Env) {
  const body = await parseJson(request);
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  console.log("AUTH: login attempt", { email });
  const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<any>();
  console.log("AUTH: DB user fetched", { found: Boolean(user), role: user?.role, status: user?.status });
  if (!user || user.password_hash !== await sha256(password)) return json({ error: "Invalid email or password." }, { status: 401 });
  if (user.role === "admin") return json({ error: "Use the secure admin login." }, { status: 403 });
  if (user.status !== "active") {
    console.log("AUTH: status check result", { allowed: false, userId: user.id, status: user.status });
    const messages: Record<UserStatus, string> = {
      pending: "Your account is awaiting admin approval.",
      rejected: "Your account has been rejected.",
      suspended: "Your account is suspended. Contact support.",
      active: "Login successful."
    };
    return json({ error: messages[user.status as UserStatus], status: user.status, user: publicUser(user) }, { status: 403 });
  }
  console.log("AUTH: status check result", { allowed: true, userId: user.id, status: user.status });
  console.log("AUTH: role assigned", { userId: user.id, role: user.role });
  const session = await createSession(env, user);
  return json(
    { ok: true, token: session.token, expiresAt: session.expiresAt, user: publicUser(user), message: "login successful" },
    { headers: { "Set-Cookie": sessionCookie(session.token), "Cache-Control": "no-store, private" } }
  );
}

async function adminLogin(request: Request, env: Env) {
  const body = await parseJson(request);
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  console.log("AUTH: secure admin login attempt", { email });
  const user = await env.DB.prepare("SELECT * FROM users WHERE email = ? AND role = 'admin'").bind(email).first<any>();
  if (!user || user.password_hash !== await sha256(password)) return json({ error: "Invalid admin credentials." }, { status: 401 });
  if (user.status !== "active") return json({ error: "Admin account is not active." }, { status: 403 });
  const session = await createAdminSession(env, user);
  return json(
    { ok: true, expiresAt: session.expiresAt, user: publicUser(user), message: "admin login successful" },
    { headers: { "Set-Cookie": adminSessionCookie(session.token), "Cache-Control": "no-store, private" } }
  );
}

async function adminMe(request: Request, env: Env) {
  const user = await currentAdmin(request, env);
  if (!user) return json({ user: null }, { headers: { "Cache-Control": "no-store, private" } });
  return json({ user: publicUser(user) }, { headers: { "Cache-Control": "no-store, private" } });
}

async function adminLogout(request: Request, env: Env) {
  const token = adminTokenFrom(request);
  if (token) await env.DB.prepare("DELETE FROM admin_sessions WHERE token = ?").bind(token).run();
  return json({ ok: true }, { headers: { "Set-Cookie": adminSessionCookie("", 0), "Cache-Control": "no-store, private" } });
}

async function me(request: Request, env: Env) {
  const user = await currentUser(request, env);
  if (!user) return json({ user: null }, { headers: { "Cache-Control": "no-store, private" } });
  return json({ user: publicUser(user) }, { headers: { "Cache-Control": "no-store, private" } });
}

async function logout(request: Request, env: Env) {
  const token = tokenFrom(request);
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
  return json({ ok: true }, { headers: { "Set-Cookie": sessionCookie("", 0), "Cache-Control": "no-store, private" } });
}

async function adminUsers(request: Request, env: Env) {
  const auth = await requireAdmin(request, env);
  if ("error" in auth) return auth.error;
  const url = new URL(request.url);
  const status = url.searchParams.get("status");
  const rows = status
    ? await env.DB.prepare("SELECT id, email, phone, full_name, country, role, status, verification_status, created_at FROM users WHERE status = ? ORDER BY created_at DESC").bind(status).all()
    : await env.DB.prepare("SELECT id, email, phone, full_name, country, role, status, verification_status, created_at FROM users ORDER BY created_at DESC").all();
  return json({ data: rows.results?.map(publicUser) || [] }, { headers: { "Cache-Control": "no-store, private" } });
}

async function updateUserStatus(request: Request, env: Env, userId: string, status: UserStatus) {
  const auth = await requireAdmin(request, env);
  if ("error" in auth) return auth.error;
  if (!["active", "rejected", "suspended", "pending"].includes(status)) return json({ error: "Invalid status." }, { status: 422 });
  console.log("APPROVAL: admin approval request", { adminId: auth.user.id, userId, requestedStatus: status });
  const result = await env.DB.prepare("UPDATE users SET status = ?, verification_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .bind(status, status === "active" ? "verified" : status === "pending" ? "pending_verification" : status, userId)
    .run();
  console.log("APPROVAL: DB update result", { success: result.success, changes: result.meta.changes, userId, status });
  if (!result.success || result.meta.changes === 0) return json({ error: "User not found." }, { status: 404 });
  await env.DB.prepare("UPDATE sessions SET status = ? WHERE user_id = ?").bind(status, userId).run();
  if (status === "active") {
    await env.DB.prepare("INSERT OR IGNORE INTO escrow_wallets (user_id) VALUES (?)").bind(userId).run();
    await env.DB.prepare("INSERT INTO notifications (id, user_id, channel, type, title, body) VALUES (?, ?, 'in_app', 'account_approved', 'Account approved', 'Your Velox Auctions account is active. You can now access your dashboard, escrow wallet, and auctions.')")
      .bind(id(), userId)
      .run();
  }
  await env.CACHE.delete(`user:${userId}:status`);
  await env.DB.prepare("INSERT INTO admin_logs (id, admin_user_id, action, entity_type, entity_id, metadata_json) VALUES (?, ?, ?, 'user', ?, ?)")
    .bind(id(), auth.user.id, `user.${status}`, userId, JSON.stringify({ status }))
    .run();
  const user = await env.DB.prepare("SELECT id, email, phone, full_name, country, role, status, verification_status, created_at FROM users WHERE id = ?").bind(userId).first<any>();
  console.log("APPROVAL: new user status", { userId, status: user?.status });
  return json({ ok: true, user: publicUser(user), message: status === "active" ? "User approved successfully" : `User ${status}` }, { headers: { "Cache-Control": "no-store, private" } });
}

async function importVehicles(request: Request, env: Env) {
  const auth = await requireAdmin(request, env);
  if ("error" in auth) return auth.error;
  const body = await parseJson(request);
  const rows = Array.isArray(body.rows) ? body.rows : [];
  const statements: D1PreparedStatement[] = [];
  const preview = rows.slice(0, 20).map((row: any, index) => ({
    index,
    vin: row.vin || row.VIN,
    lotNumber: row.lotNumber || row.lot_number || row.lot,
    title: row.title || `${row.year || ""} ${row.make || ""} ${row.model || ""}`.trim(),
    valid: Boolean((row.vin || row.VIN || "").match(/^[A-HJ-NPR-Z0-9]{11,17}$/i)),
    warnings: [row.images ? null : "No images supplied", row.location ? null : "Missing location"].filter(Boolean)
  }));

  for (const row of rows as any[]) {
    const vin = String(row.vin || row.VIN || "").trim().toUpperCase();
    const lot = String(row.lotNumber || row.lot_number || row.lot || "").trim();
    if (!vin || !lot) continue;
    const vehicleId = `IMP-${lot || vin}`;
    const year = Number(row.year || new Date().getFullYear());
    const make = String(row.make || "Unknown").trim();
    const model = String(row.model || "Vehicle").trim();
    const title = String(row.title || `${year} ${make} ${model}`).trim();
    const priceCents = Math.round(Number(row.price || row.currentBid || 0) * 100);
    const auctionId = `AUC-${vehicleId}`;
    statements.push(
      env.DB.prepare(`
        INSERT OR REPLACE INTO vehicles (id, slug, vin, lot_number, year, make, model, trim, title, odometer, location, condition_grade, title_status, primary_damage, secondary_damage, status, category, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, CURRENT_TIMESTAMP)
      `).bind(
        vehicleId,
        `${year}-${make}-${model}-${lot}`.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        vin,
        lot,
        year,
        make,
        model,
        String(row.trim || ""),
        title,
        Number(row.mileage || 0),
        String(row.location || "Pending yard assignment"),
        String(row.condition || "Inspection pending"),
        String(row.titleStatus || row.title_status || "Pending"),
        String(row.damage || row.primaryDamage || "Pending inspection"),
        String(row.secondaryDamage || ""),
        String(row.category || "Auction")
      ),
      env.DB.prepare("INSERT OR REPLACE INTO vehicle_specs (vehicle_id, engine, transmission, fuel_type, drivetrain, exterior_color, body_style, keys_available) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(vehicleId, String(row.engine || ""), String(row.transmission || ""), String(row.fuel || row.fuelType || ""), String(row.drivetrain || ""), String(row.color || ""), String(row.bodyStyle || row.body || ""), Number(Boolean(row.keysAvailable || row.keys))),
      env.DB.prepare("INSERT OR REPLACE INTO auctions (id, vehicle_id, type, status, start_at, end_at, current_bid_cents, buy_now_cents) VALUES (?, ?, 'timed', 'scheduled', CURRENT_TIMESTAMP, ?, ?, ?)")
        .bind(auctionId, vehicleId, new Date(row.auctionDate || row.auction_date || Date.now() + 86400000).toISOString(), priceCents, Math.round(Number(row.buyNow || row.buy_now || 0) * 100))
    );
    const images = Array.isArray(row.images) ? row.images : String(row.images || "").split(/[,\n]/).map((src) => src.trim()).filter(Boolean);
    images.slice(0, 12).forEach((src: string, sortOrder: number) => {
      statements.push(env.DB.prepare("INSERT OR REPLACE INTO images (id, vehicle_id, r2_key, cdn_url, alt, sort_order) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(`${vehicleId}-IMG-${sortOrder}`, vehicleId, `imports/${vehicleId}/${sortOrder}`, src, title, sortOrder));
    });
  }

  if (statements.length) await env.DB.batch(statements);
  await env.DB.prepare("INSERT INTO admin_logs (id, admin_user_id, action, entity_type, metadata_json) VALUES (?, ?, 'vehicle.import', 'vehicle', ?)")
    .bind(id(), auth.user.id, JSON.stringify({ rows: rows.length, persistedStatements: statements.length }))
    .run();
  await env.CACHE.put(`import:preview:${id()}`, JSON.stringify(preview), { expirationTtl: 900 });
  return json({ ok: true, count: rows.length, imported: statements.length > 0, preview });
}

async function notifications(request: Request, env: Env) {
  const auth = await requireRole(request, env, ["customer"]);
  if ("error" in auth) return auth.error;
  const rows = await env.DB.prepare("SELECT id, type, title, body, read_at, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 40")
    .bind(auth.user.id)
    .all();
  return json({ data: rows.results || [] }, { headers: { "Cache-Control": "no-store, private" } });
}

async function customerWallet(request: Request, env: Env) {
  const auth = await requireRole(request, env, ["customer"]);
  if ("error" in auth) return auth.error;
  await env.DB.prepare("INSERT OR IGNORE INTO escrow_wallets (user_id) VALUES (?)").bind(auth.user.id).run();
  const wallet = await env.DB.prepare("SELECT balance_cents, frozen_cents, status, updated_at FROM escrow_wallets WHERE user_id = ?").bind(auth.user.id).first();
  return json({ wallet }, { headers: { "Cache-Control": "no-store, private" } });
}

async function customerInvoices(request: Request, env: Env) {
  const auth = await requireRole(request, env, ["customer"]);
  if ("error" in auth) return auth.error;
  await env.DB.prepare("UPDATE invoices SET status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND status IN ('pending','sent','viewed') AND expires_at <= CURRENT_TIMESTAMP")
    .bind(auth.user.id)
    .run();
  const rows = await env.DB.prepare("SELECT * FROM invoices WHERE user_id = ? ORDER BY created_at DESC LIMIT 40").bind(auth.user.id).all();
  return json({ data: rows.results || [] }, { headers: { "Cache-Control": "no-store, private" } });
}

async function adminCreateInvoice(request: Request, env: Env) {
  const auth = await requireAdmin(request, env);
  if ("error" in auth) return auth.error;
  const body = await parseJson(request);
  const userId = String(body.userId || "");
  const amountCents = Number(body.amountCents || 0);
  const expiresMinutes = Math.max(Number(body.expiresMinutes || 60), 5);
  if (!userId || amountCents <= 0) return json({ error: "User and amount are required." }, { status: 422 });
  const invoiceId = id();
  const reference = `VX-${Date.now().toString(36).toUpperCase()}`;
  const expiresAt = new Date(Date.now() + expiresMinutes * 60_000).toISOString();
  await env.DB.prepare(`
    INSERT INTO invoices (id, user_id, status, amount_cents, reference, bank_name, account_holder, account_number, routing_number, swift_code, crypto_wallet, crypto_network, payment_instructions, custom_notes, expires_at)
    VALUES (?, ?, 'sent', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    invoiceId,
    userId,
    amountCents,
    reference,
    String(body.bankName || ""),
    String(body.accountHolder || ""),
    String(body.accountNumber || ""),
    String(body.routingNumber || ""),
    String(body.swiftCode || ""),
    String(body.cryptoWallet || ""),
    String(body.cryptoNetwork || ""),
    String(body.paymentInstructions || ""),
    String(body.customNotes || ""),
    expiresAt
  ).run();
  await env.DB.prepare("INSERT INTO notifications (id, user_id, channel, type, title, body) VALUES (?, ?, 'in_app', 'invoice_received', 'Invoice received', ?)")
    .bind(id(), userId, `Invoice ${reference} is ready for payment.`)
    .run();
  const invoice = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(invoiceId).first();
  return json({ ok: true, invoice }, { headers: { "Cache-Control": "no-store, private" } });
}

async function adminConfirmInvoice(request: Request, env: Env, invoiceId: string) {
  const auth = await requireAdmin(request, env);
  if ("error" in auth) return auth.error;
  const invoice = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(invoiceId).first<any>();
  if (!invoice || invoice.status === "expired") return json({ error: "Invoice is unavailable or expired." }, { status: 404 });
  await env.DB.batch([
    env.DB.prepare("UPDATE invoices SET status = 'paid', updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(invoiceId),
    env.DB.prepare("INSERT OR IGNORE INTO escrow_wallets (user_id) VALUES (?)").bind(invoice.user_id),
    env.DB.prepare("UPDATE escrow_wallets SET balance_cents = balance_cents + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?").bind(invoice.amount_cents, invoice.user_id),
    env.DB.prepare("INSERT INTO transactions (id, user_id, type, status, amount_cents, provider_reference) VALUES (?, ?, 'escrow_credit', 'completed', ?, ?)").bind(id(), invoice.user_id, invoice.amount_cents, invoice.reference),
    env.DB.prepare("INSERT INTO notifications (id, user_id, channel, type, title, body) VALUES (?, ?, 'in_app', 'escrow_funded', 'Escrow funded', ?)").bind(id(), invoice.user_id, `Escrow balance updated by invoice ${invoice.reference}.`)
  ]);
  return json({ ok: true }, { headers: { "Cache-Control": "no-store, private" } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
    if (!(await rateLimit(request, env))) return json({ error: "Rate limit exceeded." }, { status: 429 });

    const url = new URL(request.url);
    if (url.pathname === "/api/health") return json({ ok: true, edge: true, environment: env.ENVIRONMENT });
    if (url.pathname === "/api/auth/signup" && request.method === "POST") return signup(request, env);
    if (url.pathname === "/api/auth/login" && request.method === "POST") return login(request, env);
    if (url.pathname === "/api/auth/me" && request.method === "GET") return me(request, env);
    if (url.pathname === "/api/auth/logout" && request.method === "POST") return logout(request, env);
    if (url.pathname === "/api/admin/auth/login" && request.method === "POST") return adminLogin(request, env);
    if (url.pathname === "/api/admin/auth/me" && request.method === "GET") return adminMe(request, env);
    if (url.pathname === "/api/admin/auth/logout" && request.method === "POST") return adminLogout(request, env);
    if (url.pathname === "/api/admin/users" && request.method === "GET") return adminUsers(request, env);
    const statusMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/(approve|reject|suspend|pending)$/);
    if (statusMatch && request.method === "POST") {
      const nextStatus = ({ approve: "active", reject: "rejected", suspend: "suspended", pending: "pending" } as const)[statusMatch[2] as "approve" | "reject" | "suspend" | "pending"];
      return updateUserStatus(request, env, statusMatch[1], nextStatus);
    }
    if (url.pathname === "/api/vehicles" && request.method === "GET") return vehicles(request, env);
    if (url.pathname === "/api/bids" && request.method === "POST") return placeBid(request, env);
    if (url.pathname === "/api/admin/import" && request.method === "POST") return importVehicles(request, env);
    if (url.pathname === "/api/notifications" && request.method === "GET") return notifications(request, env);
    if (url.pathname === "/api/wallet" && request.method === "GET") return customerWallet(request, env);
    if (url.pathname === "/api/invoices" && request.method === "GET") return customerInvoices(request, env);
    if (url.pathname === "/api/admin/invoices" && request.method === "POST") return adminCreateInvoice(request, env);
    const invoiceMatch = url.pathname.match(/^\/api\/admin\/invoices\/([^/]+)\/confirm$/);
    if (invoiceMatch && request.method === "POST") return adminConfirmInvoice(request, env, invoiceMatch[1]);

    return json({ error: "Not found." }, { status: 404 });
  }
};
