import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

const root = fileURLToPath(new URL("../", import.meta.url));
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const cjkPattern = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/g;

function tokenEstimate(text) {
  const cjk = (text.match(cjkPattern) || []).length;
  const other = Math.max(0, text.length - cjk);
  return Math.round(cjk * 0.9 + other / 4);
}

export function validateSkill(dirName, text) {
  const errors = [];
  const warnings = [];
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { errors: ["frontmatter がない"], warnings, fields: {}, body: text };
  }
  let fields;
  try {
    fields = load(match[1]) || {};
  } catch (error) {
    return {
      errors: [`frontmatter を YAML として読めない: ${error.message}`],
      warnings,
      fields: {},
      body: match[2],
    };
  }
  const body = match[2];
  if (!body.trim()) errors.push("本文がない");
  const name = typeof fields.name === "string" ? fields.name : "";
  const description = typeof fields.description === "string" ? fields.description : "";

  if (!name) {
    errors.push("name がない");
  } else {
    if (name.length > 64) errors.push("name が 64 文字を超える");
    if (!namePattern.test(name)) errors.push("name の形式が不正");
    if (name !== dirName) errors.push(`name がディレクトリ名 ${dirName} と一致しない`);
  }
  if (!description) {
    errors.push("description がない");
  } else if (description.length > 1024) {
    errors.push("description が 1,024 文字を超える");
  }
  const optionalFields = {
    license: (value) => typeof value === "string",
    compatibility: (value) => typeof value === "string" && value.length >= 1 && value.length <= 500,
    metadata: (value) => value && typeof value === "object" && !Array.isArray(value)
      && Object.values(value).every((item) => typeof item === "string"),
    "allowed-tools": (value) => typeof value === "string",
  };
  for (const [field, valid] of Object.entries(optionalFields)) {
    if (fields[field] !== undefined && !valid(fields[field])) {
      errors.push(`${field} の形式が不正`);
    }
  }

  const bodyLines = body.split("\n").length;
  if (bodyLines > 500) warnings.push(`本文が 500 行を超える (${bodyLines} 行)`);
  const tokens = tokenEstimate(text);
  if (tokens > 5000) warnings.push(`本文が 5,000 トークン概算を超える (${tokens})`);
  return { errors, warnings, fields, body };
}

function repositorySkills() {
  const skillsDir = join(root, "skills");
  return readdirSync(skillsDir)
    .filter((name) => existsSync(join(skillsDir, name, "SKILL.md")))
    .sort()
    .map((name) => ({
      name,
      text: readFileSync(join(skillsDir, name, "SKILL.md"), "utf8"),
    }));
}

export function validateAgentMetadata(name, text) {
  const errors = [];
  const metadata = load(text) ?? {};
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    return [`${name}: agents/openai.yaml が mapping でない`];
  }
  const ui = metadata.interface;
  if (!ui || typeof ui !== "object" || Array.isArray(ui)) {
    errors.push(`${name}: interface がない`);
  } else {
    for (const field of ["display_name", "short_description"]) {
      if (typeof ui[field] !== "string" || !ui[field].trim()) {
        errors.push(`${name}: interface.${field} がないか空`);
      }
    }
    if (ui.default_prompt !== undefined
      && (typeof ui.default_prompt !== "string" || !ui.default_prompt.trim())) {
      errors.push(`${name}: interface.default_prompt が文字列でないか空`);
    }
  }
  const policy = metadata.policy;
  if (policy !== undefined && (!policy || typeof policy !== "object" || Array.isArray(policy))) {
    errors.push(`${name}: policy が mapping でない`);
  } else {
    for (const key of Object.keys(policy ?? {})) {
      if (!["products", "allow_implicit_invocation"].includes(key)) {
        errors.push(`${name}: policy.${key} は未対応`);
      }
    }
    const products = policy?.products;
    if (products !== undefined
      && (!Array.isArray(products) || products.length === 0
        || products.some((product) => !["CHAT", "CODEX"].includes(product)))) {
      errors.push(`${name}: policy.products は CHAT か CODEX を指定する`);
    }
    if (policy?.allow_implicit_invocation !== undefined
      && typeof policy.allow_implicit_invocation !== "boolean") {
      errors.push(`${name}: policy.allow_implicit_invocation が真偽値でない`);
    }
  }
  if (metadata.dependencies !== undefined
    && (!metadata.dependencies || typeof metadata.dependencies !== "object"
      || Array.isArray(metadata.dependencies)
      || Object.keys(metadata.dependencies).some((key) => key !== "tools"))) {
    errors.push(`${name}: dependencies は tools だけを指定できる`);
  }
  return errors;
}

test("全 skill が必須の仕様条件を満たす", () => {
  const results = repositorySkills().map(({ name, text }) => ({
    name,
    ...validateSkill(name, text),
  }));
  const failures = results.filter((result) => result.errors.length > 0);
  assert.deepEqual(
    failures.map(({ name, errors }) => `${name}: ${errors.join(", ")}`),
    [],
  );
});

test("agents/openai.yaml が公式の skill metadata 条件を満たす", () => {
  const failures = repositorySkills().flatMap(({ name }) => validateAgentMetadata(
    name,
    readFileSync(join(root, "skills", name, "agents/openai.yaml"), "utf8"),
  ));
  assert.deepEqual(failures, []);
});

test("不正な skill metadata を検出する", () => {
  const errors = validateAgentMetadata("probe", [
    "interface:",
    "  display_name: \"\"",
    "  default_prompt: \"\"",
    "policy:",
    "  allow_implicit_invocation: \"false\"",
    "  unknown: true",
    "dependencies:",
    "  mcp: true",
    "",
  ].join("\n"));
  assert.ok(errors.some((error) => error.includes("short_description")));
  assert.ok(errors.some((error) => error.includes("display_name")));
  assert.ok(errors.some((error) => error.includes("default_prompt")));
  assert.ok(errors.some((error) => error.includes("allow_implicit_invocation")));
  assert.ok(errors.some((error) => error.includes("policy.unknown")));
  assert.ok(errors.some((error) => error.includes("dependencies")));
  assert.ok(validateAgentMetadata("probe", "interface: []\n").some((error) => error.includes("interface")));
  assert.ok(validateAgentMetadata("probe", "interface:\n  display_name: x\n  short_description: y\npolicy: true\n").some((error) => error.includes("policy")));
  assert.ok(validateAgentMetadata("probe", "interface:\n  display_name: x\n  short_description: y\npolicy:\n  products: [WEB]\n").some((error) => error.includes("products")));
  assert.ok(validateAgentMetadata("probe", "interface:\n  display_name: x\n  short_description: y\ndependencies: []\n").some((error) => error.includes("dependencies")));
});

test("現在の skill に 5,000 トークン概算の警告がない", () => {
  const warnings = repositorySkills()
    .map(({ name, text }) => ({ name, ...validateSkill(name, text) }))
    .filter((result) => result.warnings.length > 0)
    .map((result) => result.name);
  assert.deepEqual(warnings, []);
  assert.ok(!warnings.includes("babysit"));
  assert.ok(!warnings.includes("prove-it"));
});

test("不正な name とディレクトリ名の不一致を検出する", () => {
  const result = validateSkill(
    "invalid-skill",
    readFileSync(join(root, "scripts/fixtures/invalid-skill/SKILL.md"), "utf8"),
  );
  assert.ok(result.errors.includes("name の形式が不正"));
  assert.ok(result.errors.includes("name がディレクトリ名 invalid-skill と一致しない"));
});

test("長すぎる description と本文を検出する", () => {
  const description = "x".repeat(1025);
  const body = `${"line\n".repeat(501)}`;
  const result = validateSkill(
    "long-skill",
    `---\nname: long-skill\ndescription: ${description}\n---\n${body}`,
  );
  assert.ok(result.errors.includes("description が 1,024 文字を超える"));
  assert.ok(result.warnings.some((warning) => warning.includes("500 行")));
});

test("空の本文・壊れた frontmatter・欠けた必須項目を検出する", () => {
  assert.ok(validateSkill("empty-body", "---\nname: empty-body\ndescription: d\n---\n  \n").errors.includes("本文がない"));
  assert.ok(validateSkill("no-frontmatter", "# body\n").errors.includes("frontmatter がない"));
  assert.ok(validateSkill("broken-yaml", "---\nname: [\n---\nbody\n").errors.some((error) => error.includes("YAML")));
  assert.ok(validateSkill("a".repeat(65), `---\nname: ${"a".repeat(65)}\ndescription: d\n---\nbody\n`).errors.includes("name が 64 文字を超える"));
  assert.ok(validateSkill("no-description", "---\nname: no-description\n---\nbody\n").errors.includes("description がない"));
  assert.ok(validateSkill("big", `---\nname: big\ndescription: d\n---\n${"a".repeat(21000)}\n`).warnings.some((warning) => warning.includes("5,000")));
});

test("任意項目の形式を検証する", () => {
  const document = (extra) => `---\nname: optional\ndescription: d\n${extra}---\nbody\n`;
  assert.deepEqual(validateSkill("optional", document("license: MIT\ncompatibility: Requires git\nmetadata:\n  author: x\nallowed-tools: Bash(git:*) Read\n")).errors, []);
  assert.ok(validateSkill("optional", document(`compatibility: ${"x".repeat(501)}\n`)).errors.some((error) => error.includes("compatibility")));
  assert.ok(validateSkill("optional", document("metadata:\n  - x\n")).errors.some((error) => error.includes("metadata")));
  assert.ok(validateSkill("optional", document("metadata:\n  count: 1\n")).errors.some((error) => error.includes("metadata")));
  assert.ok(validateSkill("optional", document("allowed-tools: [Bash]\n")).errors.some((error) => error.includes("allowed-tools")));
  assert.ok(validateSkill("optional", document("license: 1\n")).errors.some((error) => error.includes("license")));
});

test("babysit の参照ファイルが存在し、本体から読むよう指定されている", () => {
  const skillDir = join(root, "skills/babysit");
  const text = readFileSync(join(skillDir, "SKILL.md"), "utf8");
  const references = [...new Set(
    [...text.matchAll(/`(references\/[a-z-]+\.md)`/g)].map((match) => match[1]),
  )].sort();
  assert.deepEqual(references, [
    "references/ci-fix.md",
    "references/merge-conflict.md",
    "references/pr-operations.md",
    "references/review-and-reply.md",
  ]);
  assert.match(text, /必ず読む/);
  assert.match(text, /Draft を理由に状態取得や修正を省略しない/);
  for (const reference of references) {
    assert.ok(existsSync(join(skillDir, reference)), reference);
  }
});

test("references の全ファイルが SKILL.md から参照され、参照先も存在する", () => {
  const problems = [];
  for (const { name, text } of repositorySkills()) {
    const directory = join(root, "skills", name, "references");
    const files = existsSync(directory) ? readdirSync(directory) : [];
    for (const file of files) {
      if (!text.includes(file)) problems.push(`${name}: references/${file} が本文から参照されていない`);
    }
    for (const match of text.matchAll(/references\/([a-z0-9-]+\.md)/g)) {
      if (!files.includes(match[1])) problems.push(`${name}: references/${match[1]} が存在しない`);
    }
  }
  assert.deepEqual(problems, []);
});

test("skill が他の skill を参照・呼び出さない", () => {
  const names = repositorySkills().map(({ name }) => name);
  const problems = [];
  for (const name of names) {
    const directory = join(root, "skills", name);
    const references = join(directory, "references");
    const files = [
      join(directory, "SKILL.md"),
      join(directory, "agents/openai.yaml"),
      ...(existsSync(references) ? readdirSync(references).map((file) => join(references, file)) : []),
    ];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const other of names) {
        if (other === name) continue;
        for (const pattern of [`$${other}`, `\`${other}\``, `skills/${other}/`, `../${other}`]) {
          if (text.includes(pattern)) problems.push(`${name}: ${other} (${pattern})`);
        }
      }
    }
  }
  assert.deepEqual(problems, []);
});
