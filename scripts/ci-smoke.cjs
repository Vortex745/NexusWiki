const assert = require("node:assert/strict")
const { spawn } = require("node:child_process")
const { createPublicKey, randomBytes } = require("node:crypto")
const { once } = require("node:events")
const { mkdtemp, rm } = require("node:fs/promises")
const { createServer } = require("node:net")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { setTimeout: delay } = require("node:timers/promises")

async function main() {
  const socket = createServer().listen(0, "127.0.0.1")
  await once(socket, "listening")
  const { port } = socket.address()
  socket.close()
  await once(socket, "close")
  const base = "http://127.0.0.1:" + port + "/api/"
  const secret = randomBytes(32).toString("hex")
  if (process.env.GITHUB_ACTIONS) console.log("::add-mask::" + secret)
  const dir = await mkdtemp(join(tmpdir(), "rag-ci-"))
  const child = spawn(process.execPath, [join(__dirname, "..", "dist", "index.js")], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      OPENAI_API_KEY: "offline", OPENAI_BASE_URL: "http://127.0.0.1:1/v1", API_PORT: String(port), SQLITE_PATH: join(dir, "smoke.db"),
      BETTER_AUTH_SECRET: secret, DEMO_OIDC: "1", MASTRA_RUNTIME_MODE: "limited",
    },
    stdio: "ignore",
  })
  const closed = once(child, "close")
  let token
  async function request(path, expected, body) {
    const method = body ? "POST" : "GET"
    const response = await fetch(base + path, {
      method, redirect: "error", signal: AbortSignal.timeout(5000),
      headers: {
        ...(body && { "content-type": "application/json" }),
        ...(token && { authorization: "Bearer " + token }),
      },
      body: JSON.stringify(body),
    })
    console.log(method, path, response.status)
    assert.equal(response.status, expected, path)
    return response.json()
  }

  try {
    const deadline = Date.now() + 45000
    let config
    while (config === undefined) {
      assert.equal(child.exitCode, null, "backend exited before readiness")
      try {
        config = await request("auth/config", 200)
      } catch (error) {
        if (error.cause?.code !== "ECONNREFUSED" || Date.now() >= deadline) throw error
        await delay(150)
      }
    }
    assert.equal(config.demoAuth, true)
    assert.equal(config.registration, true)
    const { keys } = await request("auth/jwks", 200)
    assert.ok(Array.isArray(keys) && keys.length)
    for (const key of keys) assert.equal(createPublicKey({ key, format: "jwk" }).type, "public")
    const account = { id: "alice", password: randomBytes(4).toString("hex") }
    await request("auth/register", 201, account)
    token = (await request("auth/login", 200, account)).accessToken
    assert.ok(typeof token === "string" && token.length > 0, "missing accessToken")
    assert.equal((await request("session", 200)).operator, false)
    await request("admin/overview", 403)
    const chat = await request("chat", 409, { message: "hello", stream: false })
    assert.equal(chat.error, "尚未配置大模型API，请检查后重试")
  } finally {
    child.kill("SIGTERM")
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000)
    await closed
    clearTimeout(timer)
    await rm(dir, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
