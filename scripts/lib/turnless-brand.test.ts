// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Reads brand profiles from the repository checkout.
import { assert, it } from "vite-plus/test";
import { build } from "vite-plus";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as path from "node:path";
import {
  TURNLESS_BRANDS_DIR,
  TURNLESS_DEFAULT_BRAND_PATH,
  resolveTurnlessBrandPath,
  turnlessBrandAlias,
  turnlessBrandIds,
  turnlessBrandPlugin,
  type TurnlessBrand,
} from "./turnless-brand.ts";

const REQUIRED_KEYS = [
  "id",
  "name",
  "productName",
  "packageName",
  "description",
  "author",
  "copyright",
  "appId",
  "artifactName",
  "macIcon",
  "webIcons",
  "subscriptionPoolingIncluded",
  "subscriptionPoolingDefault",
  "updateFeed",
  "devOpenMcp",
  "workspaceDirName",
  "domains",
];

function loadBrands(): Map<string, TurnlessBrand> {
  const brands = new Map<string, TurnlessBrand>();
  for (const file of fsSync.readdirSync(TURNLESS_BRANDS_DIR).filter((n) => n.endsWith(".json"))) {
    brands.set(
      file.slice(0, -".json".length),
      JSON.parse(fsSync.readFileSync(path.join(TURNLESS_BRANDS_DIR, file), "utf8")),
    );
  }
  return brands;
}

it("source brand endpoints are empty or explicit bare hostnames", () => {
  for (const [file, brand] of loadBrands()) {
    assert.deepEqual(Object.keys(brand.domains).sort(), ["accounts", "relay", "site", "updates"], file);
    for (const host of Object.values(brand.domains))
      assert.match(
        host,
        /^(?:[a-z0-9-]+(\.[a-z0-9-]+)+)?$/,
        `${file} domain ${host} must be a hostname`,
      );
  }
});

it("every brand profile is complete, uniquely identified and named after its file", () => {
  const brands = loadBrands();
  assert.deepEqual([...brands.keys()].sort(), ["dev", "public"]);
  for (const [file, brand] of brands) {
    for (const key of REQUIRED_KEYS) assert.isTrue(key in brand, `${file} is missing ${key}`);
    assert.equal(brand.id, file, `${file}.json must declare id "${file}"`);
    assert.isBoolean(brand.devOpenMcp, `${file} devOpenMcp must be a boolean`);
    assert.isString(brand.workspaceDirName, `${file} workspaceDirName must be a string`);
    assert.match(
      brand.workspaceDirName,
      /^\.[a-z][a-z0-9-]*$/,
      `${file} workspaceDirName must be a dot folder name`,
    );
  }
  const appIds = [...brands.values()].map((brand) => brand.appId);
  const packageNames = [...brands.values()].map((brand) => brand.packageName);
  assert.equal(new Set(appIds).size, appIds.length, "appId must be unique per brand");
  assert.equal(new Set(packageNames).size, packageNames.length, "packageName must be unique");
  assert.deepEqual(turnlessBrandIds(), ["dev", "public"]);
});

it("the source default brand is exactly the Dev profile", () => {
  assert.equal(
    fsSync.readFileSync(TURNLESS_DEFAULT_BRAND_PATH, "utf8"),
    fsSync.readFileSync(path.join(TURNLESS_BRANDS_DIR, "dev.json"), "utf8"),
  );
});

it("source brands do not enable open MCP", () => {
  const brands = loadBrands();
  for (const [file, brand] of brands) assert.equal(brand.devOpenMcp, false, `${file} devOpenMcp`);
});

it("the public brand has no pooling and no dev MCP, and updates from turnless.sh", () => {
  const brand = loadBrands().get("public")!;
  assert.equal(brand.subscriptionPoolingIncluded, false);
  assert.equal(brand.subscriptionPoolingDefault, false);
  assert.equal(brand.devOpenMcp, false);
  assert.equal(brand.internalTools, false, "strangers never get our own machinery");
  assert.equal(brand.updateFeed, true);
  assert.equal(brand.domains.updates, "updates.turnless.sh");
  assert.equal(brand.appId, "sh.turnless.desktop");
});

it("selects the brand profile only for TURNLESS_BUILD builds and refuses a missing or unknown brand", () => {
  assert.equal(resolveTurnlessBrandPath({}), TURNLESS_DEFAULT_BRAND_PATH);
  assert.equal(
    resolveTurnlessBrandPath({ TURNLESS_BRAND: "public" }),
    TURNLESS_DEFAULT_BRAND_PATH,
    "a brand name alone never changes an unbuilt source run",
  );
  assert.equal(
    resolveTurnlessBrandPath({ TURNLESS_BUILD: "1", TURNLESS_BRAND: "public" }),
    path.join(TURNLESS_BRANDS_DIR, "public.json"),
  );
  assert.throws(
    () => resolveTurnlessBrandPath({ TURNLESS_BUILD: "1" }),
    /Building without a brand/,
  );
  assert.throws(
    () => resolveTurnlessBrandPath({ TURNLESS_BUILD: "1", TURNLESS_BRAND: "  " }),
    /Building without a brand/,
  );
  for (const brand of ["live", "../modules/branding/brand", "dev.json"])
    assert.throws(
      () => resolveTurnlessBrandPath({ TURNLESS_BUILD: "1", TURNLESS_BRAND: brand }),
      /Unknown TURNLESS_BRAND/,
    );
});

it("the brand import alias matches relative and absolute brand imports only", () => {
  const { find } = turnlessBrandAlias({ TURNLESS_BUILD: "1", TURNLESS_BRAND: "public" });
  const matches = (specifier: string) => (find as RegExp).test(specifier);
  assert.isTrue(matches("../../../turnless/modules/branding/brand.json"));
  assert.isTrue(matches("../../../../../turnless/modules/branding/brand.json"));
  assert.isTrue(matches("/repo/turnless/modules/branding/brand.json"));
  assert.isFalse(matches("./brand.json"));
  assert.isFalse(matches("../turnless/brands/dev.json"));
  assert.isFalse(matches("../turnless/modules/branding/brand.json.map"));
});

it("the selected brand replaces relative imports of the default brand in a real bundle", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const dir = await fs.mkdtemp(path.join(root, "scripts", ".vitest-brand-"));
  try {
    const entry = path.join(dir, "entry.ts");
    await fs.writeFile(
      entry,
      'import brand from "../../turnless/modules/branding/brand.json" with { type: "json" };\nexport default brand;\n',
    );
    const env = { TURNLESS_BUILD: "1", TURNLESS_BRAND: "public" };
    const bundle = async (plugin: "alias" | "plugin") => {
      const output = await build({
        configFile: false,
        root,
        logLevel: "silent",
        resolve: { alias: plugin === "alias" ? [turnlessBrandAlias(env)] : [] },
        plugins: plugin === "plugin" ? [turnlessBrandPlugin(env)] : [],
        build: {
          write: false,
          minify: false,
          lib: { entry, formats: ["es"], fileName: "brand" },
        },
      });
      const outputs = (Array.isArray(output) ? output : [output]).flatMap((o) =>
        "output" in o ? o.output : [],
      );
      return outputs
        .filter((o) => o.type === "chunk")
        .map((o) => o.code)
        .join("\n");
    };
    for (const plugin of ["alias", "plugin"] as const) {
      const code = await bundle(plugin);
      assert.include(code, "sh.turnless.desktop", plugin);
      assert.notInclude(code, "sh.turnless.desktop.dev", plugin);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 60_000);
