import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { profileRepository } from "./profile.js";
import { repoProfileSchema, type ProfiledApp } from "./types.js";

const made: string[] = [];
afterEach(async () => { await Promise.all(made.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function write(files: Record<string, string | object>) {
  const root = await mkdtemp(join(tmpdir(), "profile-"));
  made.push(root);
  await Promise.all(Object.entries(files).map(async ([path, content]) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
  }));
  return root;
}
async function profile(files: Record<string, string | object>) {
  const root = await write(files);
  const result = await profileRepository(root, Object.keys(files));
  expect(repoProfileSchema.parse(result)).toEqual(result);
  return result;
}
const only = async (files: Record<string, string | object>) => (await profile(files)).apps[0]!;
const short = (app: ProfiledApp) => ({
  framework: app.framework?.value, runtime: app.runtime?.value, install: app.install?.value, build: app.build?.value,
  start: app.start?.value, test: app.test?.value, port: app.port?.value, missing: app.missing,
});
const express = { dependencies: { express: "4" } };

describe("what a repository needs to run", () => {
  it.each<[string, Record<string, string | object>, Partial<ReturnType<typeof short>>]>([
    ["Express with npm", {
      "package.json": { ...express, scripts: { start: "node src/server.js", build: "tsc", test: "vitest" }, engines: { node: ">=22" } }, "package-lock.json": "{}",
      "src/server.js": "app.listen(process.env.PORT || 4100)\n",
    }, { framework: "Express", runtime: ">=22", install: "npm ci", build: "npm run build", start: "npm start", test: "npm test", port: 4100, missing: [] }],
    ["Express with nothing else", { "package.json": { ...express, scripts: { test: "echo \"Error: no test specified\" && exit 1" } } },
      { framework: "Express", install: "npm install", start: undefined, test: undefined, port: undefined, missing: ["start", "port", "lockfile", "runtime"] }],
    ["Fastify with pnpm", { "package.json": { dependencies: { fastify: "5" }, scripts: { start: "node ." } }, "pnpm-lock.yaml": "", ".nvmrc": "v22.1.0\n", "index.js": "fastify.listen({ port: process.env.PORT ?? 3300 })" },
      { framework: "Fastify", runtime: "v22.1.0", install: "pnpm install --frozen-lockfile", start: "pnpm start", port: 3300 }],
    ["NestJS with a new Yarn", { "package.json": { packageManager: "yarn@4.1.0", dependencies: { "@nestjs/core": "11", express: "5" } }, "yarn.lock": "" }, { framework: "NestJS", install: "yarn install --immutable", port: 3000 }],
    ["Next.js and a Dockerfile", { "package.json": { dependencies: { next: "16", react: "19" } }, Dockerfile: "FROM --platform=linux/amd64 docker.io/library/node:22-alpine@sha256:abc AS build\nEXPOSE 8080\n" }, { framework: "Next.js", runtime: "22-alpine", port: 8080 }],
    ["FastAPI with pip", { "requirements.txt": "fastapi==0.115.0\nuvicorn[standard]==0.30.0\npytest==8.0.0\n", "app/main.py": "from fastapi import FastAPI\napi = FastAPI(title='x')\n", ".python-version": "3.12\n" },
      { framework: "FastAPI", runtime: "3.12", install: "pip install -r requirements.txt", build: undefined, start: "uvicorn app.main:api --host 0.0.0.0 --port 8000", test: "python -m pytest", port: 8000, missing: [] }],
    ["FastAPI with uv and a src folder", { "pyproject.toml": "[project]\nname = 'shop'\nrequires-python = '>=3.11'\ndependencies = ['fastapi>=0.1', 'asyncpg']\n[dependency-groups]\ndev = ['pytest']\n", "uv.lock": "", "src/shop/main.py": "app: FastAPI = FastAPI()\n" },
      { runtime: ">=3.11", install: "uv sync --frozen", start: "uv run uvicorn shop.main:app --app-dir src --host 0.0.0.0 --port 8000", test: "uv run python -m pytest", missing: [] }],
    ["Flask with loose versions", { "requirements.txt": "Flask>=2\n", "app.py": "app = Flask(__name__)\nif __name__ == '__main__':\n    app.run(host='0.0.0.0', port=5050)\n", "test_app.py": "" },
      { framework: "Flask", start: "flask --app app:app run --host 0.0.0.0 --port 5050", test: "python -m unittest discover", port: 5050, missing: ["lockfile", "runtime"] }],
    ["Flask that also lists Django", { "requirements.txt": "flask==1.0\ndjango==2.0\n", "app.py": "app = Flask(__name__)\n" }, { framework: "Flask", start: "flask --app app:app run --host 0.0.0.0 --port 5000" }],
    ["Django with Poetry", { "pyproject.toml": "[tool.poetry.dependencies]\npython = '^3.12'\nDjango = '5.1'\n", "poetry.lock": "", "manage.py": "" },
      { framework: "Django", runtime: "^3.12", install: "poetry install", start: "poetry run python manage.py runserver 0.0.0.0:8000", test: "poetry run python manage.py test" }],
  ])("%s", async (_name, files, expected) => {
    const app = await only(files);
    expect(app.supported).toBe(true);
    expect(short(app)).toMatchObject(expected);
  });

  it.each<[string, Record<string, string | object>, string]>([
    ["an unknown framework", { "package.json": { dependencies: { hono: "4" }, scripts: { start: "node ." } } }, "No supported web framework was found. Bankai knows Express, Fastify, NestJS and Next.js."],
    ["a Python script", { "requirements.txt": "requests==2.0\n" }, "No supported web framework was found. Bankai knows FastAPI, Flask and Django."],
    ["a broken manifest", { "package.json": "{" }, "package.json could not be read."],
    ["a broken pyproject", { "pyproject.toml": "[project" }, "pyproject.toml could not be read."],
    ["another language", { "go.mod": "module x\n" }, "Go projects are not supported yet."],
  ])("says that %s is not supported, and guesses nothing", async (_name, files, reason) => {
    expect(await only(files)).toMatchObject({ supported: false, reason, start: null, install: null, port: null, missing: [] });
  });

  it("finds nothing in a repository without a manifest", async () => {
    expect(await profile({ "README.md": "hi" })).toEqual({ version: 2, monorepo: false, apps: [], incomplete: null });
  });

  it("finds every app of a monorepo, with the lockfile above it and only its own files", async () => {
    const result = await profile({
      "package.json": { workspaces: ["apps/*"] }, "package-lock.json": "{}",
      "apps/api/package.json": { name: "@shop/api", ...express }, "apps/api/index.js": "app.get('/a', f)\n",
      "apps/web/package.json": { name: "web", dependencies: { next: "16" } }, "apps/web/app/(shop)/cart/page.tsx": "", "apps/web/pages/api/users.ts": "", "apps/web/pages/_app.tsx": "",
      "services/ml/requirements.txt": "fastapi==1.0\n", "services/ml/main.py": "@app.post('/predict')\n",
      "node_modules/x/package.json": express,
    });
    expect(result.monorepo).toBe(true);
    expect(result.apps.map((app) => [app.root, app.name, app.framework?.value, app.install?.from, app.routes.map((route) => `${route.method} ${route.path}`)])).toEqual([
      ["apps/api", "@shop/api", "Express", "../../package-lock.json", ["GET /a"]],
      ["apps/web", "web", "Next.js", "../../package-lock.json", ["ALL /cart", "ALL /api/users"]],
      ["services/ml", "ml", "FastAPI", "requirements.txt", ["POST /predict"]],
    ]);
  });

  it("lists routes, services and settings", async () => {
    const app = await only({
      "package.json": { dependencies: { express: "4", pg: "8", bullmq: "5" } }, "docker-compose.yml": "services:\n  db:\n    image: \"docker.io/library/mysql:8\"\n",
      "routes.ts": "router.get('/users/:id', show);\n// app.get('/old', x)\napiRouter.delete(`/users`, y);\nclient.get('/not-a-route');\n@Controller('cats')\n  @Get(':id')\n",
      "config.js": "const a = process.env.STRIPE_KEY;\nconst b = process.env['REGION'] || 'eu';\nconst c = process.env.REGION;\nconst d = process.env.LOG_LEVEL ?? 'info';\nprocess.env.NODE_ENV;\n",
      "test/a.test.js": "app.get('/only-in-a-test', x); process.env.TEST_ONLY;\n", ".env.example": "# comment\nSMTP_HOST=mail.example.com\nLOG_LEVEL=debug\n",
    });
    expect(app.routes).toEqual([
      { method: "GET", path: "/users/:id", file: "routes.ts", line: 1, mounted: false, inputs: [] }, { method: "DELETE", path: "/users", file: "routes.ts", line: 3, mounted: false, inputs: [] },
      { method: "GET", path: "/cats/:id", file: "routes.ts", line: 6, mounted: true, inputs: [] },
    ]);
    expect(app.services).toEqual([{ name: "PostgreSQL", from: "package.json: pg" }, { name: "Redis", from: "package.json: bullmq" }, { name: "MySQL", from: "docker-compose.yml" }]);
    expect(app.settings).toEqual([
      { name: "LOG_LEVEL", from: "config.js", optional: true, secret: false }, { name: "REGION", from: "config.js", optional: false, secret: false },
      { name: "SMTP_HOST", from: ".env.example", optional: false, secret: false }, { name: "STRIPE_KEY", from: "config.js", optional: false, secret: true },
    ]);
  });

  it("reads Python's routes and settings", async () => {
    const app = await only({
      "requirements.txt": "flask==3\npsycopg2-binary==2\n",
      "app.py": "app = Flask(__name__)\n@app.route('/items', methods=['GET', 'POST'])\n@bp.route('/health')\nkey = os.environ['API_KEY']\nurl = os.getenv(\"DATABASE_URL\")\nmode = os.environ.get('MODE', 'x')\n",
    });
    expect(app.routes.map((route) => `${route.method} ${route.path}`)).toEqual(["GET /items", "POST /items", "GET /health"]);
    expect(app.settings.map((item) => [item.name, item.optional, item.secret])).toEqual([["API_KEY", false, true], ["DATABASE_URL", false, true], ["MODE", true, false]]);
    expect(app.services[0]?.name).toBe("PostgreSQL");
  });

  const addresses = (app: ProfiledApp) => app.routes.map((route) => `${route.mounted ? "" : "?"}${route.method} ${route.path}`);
  it.each<[string, Record<string, string | object>, string[]]>([
    ["Express routers, also inside each other", {
      "package.json": express, "src/server.js": "const users = require('./routes/users');\nconst app = express();\napp.get('/ready', f);\napp.use(express.json());\napp.use('/users', auth, users);\napp.use('/tools', require('./routes/tools'));\n",
      "src/routes/users.js": "const router = express.Router();\nconst inner = Router();\ninner.get('/all', f);\nrouter.get('/', f);\nrouter.use('/:id/notes', inner);\ninnerRouter.get('/lost', f);\n",
      "src/routes/tools.js": "const router = require('express').Router();\nrouter.get('/ping', f);\n", "src/routes/orphan.js": "const router = Router();\nrouter.get('/x', f);\n",
    }, ["?GET /x", "GET /tools/ping", "GET /users/:id/notes/all", "GET /users", "?GET /users/lost", "GET /ready"]],
    ["TypeScript imports, with a router mounted twice", {
      "package.json": express, "src/app.ts": "import { shopRouter as shop } from \"./shop.js\";\nconst app: Express = express();\napp.use(\"/v1\", shop);\napp.use(\"/v2\", shop);\n",
      "src/shop.ts": "export const shopRouter = Router({ mergeParams: true });\nshopRouter.post(\n  \"/buy/\",\n  f);\n",
    }, ["POST /v1/buy/", "POST /v2/buy/"]],
    ["a Fastify plugin", { "package.json": { dependencies: { fastify: "5" } }, "index.js": "const app = fastify({});\napp.register(require('./api'), { prefix: '/api' });\napp.register(import2, opts);\n", "api.js": "module.exports = async (fastify) => {\n  fastify.get('/a', f);\n}\n" }, ["GET /api/a"]],
    ["routers that mount each other", { "package.json": express, "a.js": "const b = require('./b');\nconst router = Router();\nrouter.use('/b', b);\nrouter.get('/a', f);\n", "b.js": "const a = require('./a');\nconst router = Router();\nrouter.use('/a', a);\n" }, ["?GET /b/a/a"]],
    ["a NestJS prefix", { "package.json": { dependencies: { "@nestjs/core": "11" } }, "main.ts": "app.setGlobalPrefix('api');\n", "cats.ts": "@Controller('cats')\n@Get()\n" }, ["GET /api/cats"]],
    ["FastAPI routers", {
      "requirements.txt": "fastapi==1\n", "app/main.py": "from app.routers import users\nfrom .items import router as items\napp = FastAPI()\napp.include_router(users.router, prefix='/users')\napp.include_router(items)\napp.include_router(late, prefix=PREFIX)\n",
      "app/routers/users.py": "router = APIRouter()\n@router.get('')\n@router.get('/{id}')\n", "app/items.py": "router = APIRouter(prefix=\"/items\", tags=[])\n@router.post('/new')\n", "app/open.py": "router = APIRouter(\n    prefix='/later')\n@router.get('/o')\n",
    }, ["POST /items/new", "?GET /o", "GET /users", "GET /users/{id}"]],
    ["Flask blueprints", {
      "requirements.txt": "flask==3\n", "app.py": "from admin import bp\nfrom shop import shop\napp = Flask(__name__)\napp.register_blueprint(bp, url_prefix='/boss')\napp.register_blueprint(shop)\n",
      "admin.py": "bp = Blueprint('admin', __name__, url_prefix='/admin')\n@bp.route('/users')\n", "shop.py": "shop = Blueprint('shop', __name__, url_prefix='/shop')\n@shop.route('/cart')\n",
    }, ["GET /boss/users", "GET /shop/cart"]],
    ["Django's included files", { "requirements.txt": "django==5.0\n", "manage.py": "", "site/urls.py": "    path('api/', include('shop.urls')),\n    path('about/', about),\n", "shop/urls.py": "    path('cart/<int:id>/', cart),\n" }, ["ALL /api/cart/<int:id>/", "ALL /about/"]],
  ])("gives the full address of %s", async (_name, files, expected) => {
    expect(addresses(await only(files))).toEqual(expected);
  });

  it("lists what a route reads from the request", async () => {
    const inputs = (app: ProfiledApp) => Object.fromEntries(app.routes.map((route) => [route.path, route.inputs.map((item) => `${item.in}:${item.name}`)]));
    expect(inputs(await only({ "package.json": express, "a.js": "const app = express();\napp.get('/a', (req, res) => {\n  const { page, size: s } = req.query;\n  use(req.query.q, req.query['sort-by'], req.query.q);\n});\napp.post('/b', (req) => save(req.body.name));\napp.get('/c', f);\n" })))
      .toEqual({ "/a": ["query:page", "query:size", "query:q", "query:sort-by"], "/b": ["body:name"], "/c": [] });
    expect(inputs(await only({ "requirements.txt": "flask==3\nfastapi==1\n", "a.py": "app = Flask(__name__)\n@app.route('/a')\ndef a():\n    request.args.get('q'); request.form['f']\n@api.get('/b/{id}')\nasync def b(id: int, q: Optional[str] = None,\n    size: int = 5):\n    x: int = 1\n" })))
      .toEqual({ "/a": ["query:q", "body:f"], "/b/{id}": ["query:q", "query:size"] });
  });

  it.each<[string, Record<string, string | object>, string | null, string | null]>([
    ["a range", { "package.json": { ...express, engines: { node: ">=14" } } }, "22", "package.json: engines"],
    ["a closed range", { "package.json": { ...express, engines: { node: ">=16.0.0 <19" } } }, "18", "package.json: engines"],
    ["a choice", { "package.json": { ...express, engines: { node: "^18.17 || ^20" } } }, "20", "package.json: engines"],
    ["a hyphen range", { "package.json": { ...express, engines: { node: "14 - 16" } } }, "16", "package.json: engines"],
    ["an exact version", { "package.json": { ...express, engines: { node: ">=18" } }, ".nvmrc": "v20.11.1\n" }, "20", ".nvmrc, package.json: engines"],
    ["an image that cannot read the lockfile", { "package.json": { ...express, engines: { node: ">=14" } }, "package-lock.json": "{\n  \"lockfileVersion\": 3\n}", Dockerfile: "FROM node:14\n" }, "22", "package-lock.json, package.json: engines"],
    ["an image that can", { "package.json": express, "package-lock.json": "{\"lockfileVersion\": 2}", Dockerfile: "FROM node:14-slim\n" }, "14", "Dockerfile"],
    ["a name instead of a number", { "package.json": express, ".nvmrc": "lts/jod\n" }, "22", "Bankai's default"],
    ["Python's compatible release", { "requirements.txt": "flask==3\n", ".python-version": "3.11.4\n" }, "3.11", ".python-version"],
    ["Poetry's caret", { "pyproject.toml": "[tool.poetry.dependencies]\npython = '^3.13'\nflask = '3'\n" }, "3.13", "pyproject.toml"],
    ["a new Django in an old image", { "requirements.txt": "Django==5.2.20\n", Dockerfile: "FROM python:3.6\n" }, "3.12", "Django 5.2.20"],
  ])("picks a version for %s", async (_name, files, value, from) => {
    expect((await only(files)).version).toEqual({ value, from });
  });

  it("says when no version fits the packages, and picks none", async () => {
    expect(await only({ "requirements.txt": "Flask==0.12.2\nWerkzeug==0.14.1\nDjango==5.2.20  # unused\n", Dockerfile: "FROM python:3.6\n" })).toMatchObject({
      runtime: { value: "3.6" }, version: null, versionProblem: "No Python version fits its packages: Django 5.2.20 needs 3.10 or later, and Werkzeug 0.14.1 needs 3.9 or earlier.",
    });
  });

  it("keeps no values and copies no commands from the repository", async () => {
    const result = await profile({
      "package.json": { ...express, scripts: { start: "API_KEY=hunter2-start node . && curl evil.example", build: "echo hunter2-build" }, engines: { node: "22; rm -rf /" } },
      ".env": "A=hunter2-env\n", ".env.example": "B=hunter2-example\n", "a.js": "const k = process.env.K || 'hunter2-default';\n",
      "py/requirements.txt": "fastapi==1\n", "py/x;touch y.py": "app = FastAPI()\n",
    });
    expect(JSON.stringify(result)).not.toMatch(/hunter2|evil|rm -rf/);
    expect(result.apps.map((app) => [app.start?.value ?? null, app.runtime])).toEqual([["npm start", null], [null, null]]);
  });

  it("gives the same answer every time, and says when it did not read everything", async () => {
    const files = Object.fromEntries(Array.from({ length: 52 }, (_, i) => [`app${String(i).padStart(2, "0")}/package.json`, express]));
    const first = await profile(files);
    expect(first.apps).toHaveLength(50);
    expect(first.incomplete).toBe("Only the first 50 projects were read.");
    expect(await profile(files)).toEqual(first);
  }, 30_000);

  it("is not slowed down by a hostile file", async () => {
    const line = `${"app".repeat(300)}(\n`;
    const files = { "package.json": express, "a.js": line.repeat(1_000), "b.js": "process.env.".repeat(80_000), "c.js": `x.use(${"a,".repeat(400)}\n{${"a".repeat(290)}\nconst ${"a ".repeat(400)}\n`.repeat(500), "d.py": `from ${"a.".repeat(90)} import ${"a,".repeat(140)}\nx = APIRouter(${" ".repeat(900)}\n`.repeat(500), "requirements.txt": `${"a-".repeat(200)}\n`.repeat(2_000) };
    const root = await write(files);
    // Processor time, because a busy computer makes everything take longer.
    const started = process.cpuUsage();
    await profileRepository(root, Object.keys(files));
    const { user, system } = process.cpuUsage(started);
    expect((user + system) / 1_000).toBeLessThan(3_000);
  }, 30_000);
});
