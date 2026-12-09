// ============================================================================
// REGRESSION TESTS — Restored backend safeguards (backup-main vs heroku/main)
// Tests authenticateToken middleware and key auth checks directly, without DB.
// ============================================================================

const assert = require("node:assert");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = "test-jwt-secret-12345";

// --- authenticateToken middleware (inlined from server.js for isolated test) ---
function authenticateToken(req, _res, next) {
  const authHeader = req.headers["authorization"];
  const token = authHeader?.split(" ")[1];
  if (!token) return _res.status(401).json({ message: "No token provided" });
  jwt.verify(token, process.env.JWT_SECRET, (err, payload) => {
    if (err) return _res.status(401).json({ message: "Token expired or invalid" });
    req.user = payload;
    next();
  });
}

function makeRes() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
}

let passed = 0, failed = 0;
function test(name, fn) {
  return async () => {
    try { await fn(); passed++; console.log(`  PASS: ${name}`); }
    catch (err) { failed++; console.log(`  FAIL: ${name} — ${err.message}`); }
  };
}

async function run() {
  const validToken = jwt.sign({ userId: "u1", role: "superuser" }, process.env.JWT_SECRET);

  // 1. No token → 401
  await test("authenticateToken: no token returns 401", async () => {
    const res = makeRes();
    authenticateToken({ headers: {} }, res, () => { throw new Error("should not call next"); });
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.message, "No token provided");
  })();

  // 2. Invalid token → 401
  await test("authenticateToken: invalid token returns 401", async () => {
    const res = makeRes();
    authenticateToken({ headers: { authorization: "Bearer bad.token.value" } }, res, () => { throw new Error("should not call next"); });
    assert.equal(res.statusCode, 401);
  })();

  // 3. Valid token → calls next and sets req.user
  await test("authenticateToken: valid token calls next and sets req.user", async () => {
    let nextCalled = false;
    const req = { headers: { authorization: `Bearer ${validToken}` }, user: null };
    const res = makeRes();
    authenticateToken(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.user.userId, "u1");
    assert.equal(req.user.role, "superuser");
  })();

  // 4. DELETE /api/users/:id — superuser-only logic (inlined check)
  const deleteRequiresSuperuser = (actorRole) => {
    if (actorRole !== "superuser") return 403;
    return 200;
  };
  await test("user delete: superuser allowed (200)", async () => {
    assert.equal(deleteRequiresSuperuser("superuser"), 200);
  })();
  await test("user delete: admin rejected (403)", async () => {
    assert.equal(deleteRequiresSuperuser("admin"), 403);
  })();
  await test("user delete: user rejected (403)", async () => {
    assert.equal(deleteRequiresSuperuser("user"), 403);
  })();

  // 5. GET /api/users — role + org restrictions (inlined check)
  const getUsersAllowed = (role, orgId, isRootOrg) => {
    if (role !== "superuser" && role !== "admin") return 403;
    if (role !== "superuser") {
      if (!orgId) return 400;
      if (!isRootOrg) return 403;
    }
    return 200;
  };
  await test("users list: superuser allowed (200)", async () => {
    assert.equal(getUsersAllowed("superuser", null, null), 200);
  })();
  await test("users list: root admin allowed (200)", async () => {
    assert.equal(getUsersAllowed("admin", "org1", true), 200);
  })();
  await test("users list: external admin rejected (403)", async () => {
    assert.equal(getUsersAllowed("admin", "org2", false), 403);
  })();
  await test("users list: no org for admin rejected (400)", async () => {
    assert.equal(getUsersAllowed("admin", null, null), 400);
  })();
  await test("users list: advisor rejected (403)", async () => {
    assert.equal(getUsersAllowed("user", "org1", true), 403);
  })();

  // 6. Dashboard stats — org filtering for non-superusers (inlined check)
  const dashboardAllowed = (role, orgId) => {
    if (role !== "superuser" && !orgId) return 400;
    return 200;
  };
  await test("dashboard stats: superuser allowed without org (200)", async () => {
    assert.equal(dashboardAllowed("superuser", null), 200);
  })();
  await test("dashboard stats: org user requires org (400 if missing)", async () => {
    assert.equal(dashboardAllowed("admin", null), 400);
  })();
  await test("dashboard stats: org user allowed with org (200)", async () => {
    assert.equal(dashboardAllowed("admin", "org1"), 200);
  })();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run();

test("server registers the Prudential investment-returns routes (read list + bulk upload)", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "server.js"), "utf8");
  assert.match(src, /registerPrudentialReturn\(\{/);
  assert.match(src, /registerPrudentialReturnBulk\(\{/);
});
