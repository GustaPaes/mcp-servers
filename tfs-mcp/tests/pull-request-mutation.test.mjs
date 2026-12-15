import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const auditPath = path.join(os.tmpdir(), `tfs-mcp-pr-audit-${process.pid}.jsonl`);
fs.rmSync(auditPath, { force: true });
process.env.TFS_URL = "https://tfs.example.com";
process.env.TFS_COLLECTION = "ExampleCollection";
process.env.TFS_PROJECT = "ExampleProject";
process.env.TFS_REPO = "example-repo";
process.env.TFS_PAT = "synthetic-test-pat";
process.env.TFS_PR_AUTO_COMPLETE = "false";
process.env.TFS_PR_KEEP_BRANCHES = "shared/*";
process.env.TFS_AUDIT_LOG_PATH = auditPath;

const { toolCreatePR, toolUpdatePR, toolSetPRVote } = await import("../src/tools/pull-request.js");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("auto-complete respects protected and shared sources, draft and explicit opt-out", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  for (const scenario of ["topic", "policy", "locked", "default", "shared/topic", "other", "keep", "draft", "manual", "failed"]) {
    const pr = {
      pullRequestId: 42, repository: { id: "repo-id" }, status: "active", createdBy: { id: "user-id" },
      sourceRefName: "refs/heads/" + scenario, targetRefName: "refs/heads/develop", isDraft: scenario === "draft",
    };
    let patch;
    globalThis.fetch = async (url, options) => {
      const path = new URL(url).pathname;
      if (options.method === "POST") return jsonResponse(pr);
      if (options.method === "PATCH") {
        patch = JSON.parse(options.body);
        return jsonResponse(pr);
      }
      if (path.endsWith("/pullrequests/42")) return jsonResponse(scenario === "failed" ? pr : { ...pr, ...patch });
      if (path.endsWith("/refs")) return jsonResponse({ value: [{ name: pr.sourceRefName, isLocked: scenario === "locked" }] });
      if (path.endsWith("/configurations")) return jsonResponse({ value: scenario === "policy" ? [{ isEnabled: true, isBlocking: true }] : [] });
      if (path.endsWith("/pullrequests")) {
        const source = new URL(url).searchParams.has("searchCriteria.sourceRefName");
        return jsonResponse({ value: source ? [pr] : scenario === "other" ? [{ pullRequestId: 99 }] : [] });
      }
      return jsonResponse({ defaultBranch: "refs/heads/default" });
    };
    const result = await toolCreatePR({
      source_branch: scenario, target_branch: "develop", titulo: "ajusta o fluxo de entrega",
      resumo: "valida a configuração de conclusão do pedido", auto_complete: scenario !== "manual",
      isDraft: pr.isDraft, delete_source_branch: scenario !== "keep", confirm: true,
      requestedBy: "teste", reason: "validar conclusão",
    });
    if (pr.isDraft || scenario === "manual") {
      assert.equal(patch, undefined);
      continue;
    }
    assert.deepEqual(patch.autoCompleteSetBy, pr.createdBy);
    assert.deepEqual(patch.completionOptions, {
      deleteSourceBranch: ["topic", "failed"].includes(scenario), bypassPolicy: false, transitionWorkItems: false,
    }, scenario);
    assert.equal(result.partial, scenario === "failed");
  }
});

test("votes only as the authenticated reviewer and verifies the reviewed revision", async t => {
  const id = "12345678-1234-4123-8123-123456789abc";
  const sha = "a".repeat(40);
  const pr = { pullRequestId: 42, status: "active", sourceRefName: "refs/heads/feature",
    targetRefName: "refs/heads/integration", lastMergeSourceCommit: { commitId: sha }, reviewers: [] };
  const input = { id: 42, repo: "example-repo", expected_sha: sha, decision: "approve" };
  const writes = [];
  let ignore = false;
  let changeHead = false;
  t.after(() => fs.rmSync(auditPath, { force: true }));
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/ExampleCollection/_apis/connectionData") {
      assert.equal(new URL(url).searchParams.get("api-version"), "7.0-preview.1");
      if (changeHead) pr.lastMergeSourceCommit.commitId = "b".repeat(40);
      return jsonResponse({ authenticatedUser: { id } });
    }
    if (options.method === "PUT") {
      assert.ok(path.endsWith(`/pullrequests/42/reviewers/${id}`));
      const body = JSON.parse(options.body);
      assert.equal(body.id, id);
      writes.push(body.vote);
      if (!ignore) pr.reviewers = [body];
      return jsonResponse(body);
    }
    assert.ok(path.endsWith("/pullrequests/42"));
    return jsonResponse(pr);
  });
  assert.equal((await toolSetPRVote({ ...input, dry_run: true })).willMutate, false);
  await assert.rejects(toolSetPRVote({ ...input, decision: "unexpected" }));
  await assert.rejects(toolSetPRVote({ ...input, expected_sha: "c".repeat(40) }), /divergente/);
  assert.equal((await toolSetPRVote(input)).changed, true);
  assert.equal((await toolSetPRVote(input)).changed, false);
  await toolSetPRVote({ ...input, decision: "waiting_for_author" });
  await toolSetPRVote({ ...input, decision: "reject" });
  assert.deepEqual(writes, [10, -5, -10]);
  ignore = true;
  await assert.rejects(toolSetPRVote(input), /confirmar o voto/);
  changeHead = true;
  await assert.rejects(toolSetPRVote(input), /mudou/);
  assert.equal(writes.length, 4);
  pr.status = "completed";
  await assert.rejects(toolSetPRVote(input), /inativo/);
});

test("confirmed PR creation writes and audits a real work item ArtifactLink", async () => {
  const previousFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const request = {
      url: String(url),
      method: options.method ?? "GET",
      body: options.body ? JSON.parse(options.body) : null,
      contentType: options.headers?.["Content-Type"],
    };
    requests.push(request);

    if (request.method === "POST" && request.url.includes("/pullrequests")) {
      return jsonResponse({
        pullRequestId: 42,
        title: "corrige vinculos dos itens relacionados",
        artifactId:
          "vstfs:///Git/PullRequestId/11111111-1111-1111-1111-111111111111%2F22222222-2222-2222-2222-222222222222%2F42",
        repository: {
          id: "22222222-2222-2222-2222-222222222222",
          name: "example-repo",
          project: { id: "11111111-1111-1111-1111-111111111111" },
        },
      });
    }
    if (request.method === "GET" && request.url.includes("/wit/workitems/301")) {
      return jsonResponse({ id: 301, rev: 7, relations: [] });
    }
    if (request.method === "PATCH" && request.url.includes("/wit/workitems/301")) {
      return jsonResponse({ id: 301, rev: 8 });
    }
    return jsonResponse({ message: "unexpected synthetic request" }, 500);
  };

  try {
    const result = await toolCreatePR({
      source_branch: "feature/exemplo",
      target_branch: "develop",
      titulo: "corrige vinculos dos itens relacionados",
      resumo: "corrige de forma segura os vinculos dos itens relacionados",
      work_item_ids: [301, "301"],
      dry_run: false,
      confirm: true,
      reason: "validar criacao com vinculo real",
      requestedBy: "teste automatizado",
    });

    assert.equal(result.willMutate, true);
    assert.equal(result.dryRun, false);
    assert.deepEqual(result.workItemLinks, {
      status: "complete",
      requestedIds: [301],
      linkedIds: [301],
      addedIds: [301],
      alreadyLinkedIds: [],
      failed: [],
    });

    const createRequest = requests.find((request) => request.method === "POST");
    assert.equal("isDraft" in createRequest.body, false);
    assert.equal(requests.filter(request => request.method === "GET" && request.url.includes("/pullrequests/")).length, 0);
    assert.equal("workItemRefs" in createRequest.body, false);
    assert.equal(result.partial, false);
    assert.deepEqual(result.warnings, []);
    const linkRequest = requests.find((request) => request.method === "PATCH");
    assert.equal(linkRequest.contentType, "application/json-patch+json");
    assert.deepEqual(linkRequest.body[0], { op: "test", path: "/rev", value: 7 });
    assert.deepEqual(linkRequest.body[1], {
      op: "add",
      path: "/relations/-",
      value: {
        rel: "ArtifactLink",
        url: "vstfs:///Git/PullRequestId/11111111-1111-1111-1111-111111111111%2F22222222-2222-2222-2222-222222222222%2F42",
        attributes: { name: "Pull Request" },
      },
    });

    const auditEntries = fs
      .readFileSync(auditPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      auditEntries.map((entry) => entry.status),
      ["applying", "applied"]
    );
    assert.deepEqual(auditEntries[1].result.workItemLinks.linkedIds, [301]);
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(auditPath, { force: true });
  }
});

test("confirmed PR update reconciles requested work item links", async () => {
  fs.rmSync(auditPath, { force: true });
  const previousFetch = globalThis.fetch;
  const requests = [];
  const pullRequest = {
    pullRequestId: 42,
    description: `Human summary\n<!-- tfs-mcp-delivery:${'a'.repeat(64)}:begin -->\nFinal managed evidence\n<!-- tfs-mcp-delivery:${'a'.repeat(64)}:end -->`,
    title: "ajusta metadados dos itens relacionados",
    sourceRefName: "refs/heads/feature/exemplo",
    targetRefName: "refs/heads/develop",
    artifactId:
      "vstfs:///Git/PullRequestId/11111111-1111-1111-1111-111111111111%2F22222222-2222-2222-2222-222222222222%2F42",
    repository: {
      id: "22222222-2222-2222-2222-222222222222",
      name: "example-repo",
      project: { id: "11111111-1111-1111-1111-111111111111" },
    },
  };
  globalThis.fetch = async (url, options = {}) => {
    const request = {
      url: String(url),
      method: options.method ?? "GET",
      body: options.body ? JSON.parse(options.body) : null,
      contentType: options.headers?.["Content-Type"],
    };
    requests.push(request);

    if (request.method === "GET" && request.url.includes("/pullrequests/42")) {
      return jsonResponse(pullRequest);
    }
    if (request.method === "PATCH" && request.url.includes("/pullrequests/42")) {
      return jsonResponse({ ...pullRequest, title: request.body.title, description: request.body.description });
    }
    if (request.method === "GET" && request.url.includes("/wit/workitems/302")) {
      return jsonResponse({ id: 302, rev: 9, relations: [] });
    }
    if (request.method === "PATCH" && request.url.includes("/wit/workitems/302")) {
      return jsonResponse({ id: 302, rev: 10 });
    }
    return jsonResponse({ message: "unexpected synthetic request" }, 500);
  };

  try {
    const result = await toolUpdatePR({
      id: 42,
      repo: "example-repo",
      titulo: "ajusta metadados dos itens relacionados",
      resumo: "ajusta de forma segura os metadados dos itens relacionados",
      work_item_ids: [302],
      dry_run: false,
      confirm: true,
      reason: "validar atualizacao com vinculo real",
      requestedBy: "teste automatizado",
    });

    assert.equal(result.willMutate, true);
    assert.deepEqual(result.workItemLinks.addedIds, [302]);
    const metadataRequest = requests.find(
      (request) => request.method === "PATCH" && request.url.includes("/pullrequests/42")
    );
    assert.equal(metadataRequest.contentType, "application/json");
    assert.equal("isDraft" in metadataRequest.body, false);
    assert.equal(requests.filter(request => request.method === "GET" && request.url.includes("/pullrequests/42")).length, 2);
    assert(metadataRequest.body.description.includes('Final managed evidence'));
    assert.equal(result.description, metadataRequest.body.description);
    assert.equal(result.delivery.evidenceLevel, 'unverified');
    assert.equal("workItemRefs" in metadataRequest.body, false);
    const linkRequest = requests.find(
      (request) => request.method === "PATCH" && request.url.includes("/wit/workitems/302")
    );
    assert.equal(linkRequest.contentType, "application/json-patch+json");
    assert.equal(linkRequest.body[1].value.rel, "ArtifactLink");

    const auditEntries = fs
      .readFileSync(auditPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      auditEntries.map((entry) => entry.status),
      ["applying", "applied"]
    );
    assert.deepEqual(auditEntries[1].result.workItemLinks.linkedIds, [302]);
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(auditPath, { force: true });
  }
});

test("reports a sanitized partial result when PR metadata succeeds but linking fails", async () => {
  fs.rmSync(auditPath, { force: true });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const requestUrl = String(url);
    const method = options.method ?? "GET";
    if (method === "POST" && requestUrl.includes("/pullrequests")) {
      return jsonResponse({
        pullRequestId: 43,
        title: "corrige retorno parcial dos itens relacionados",
        artifactId:
          "vstfs:///Git/PullRequestId/11111111-1111-1111-1111-111111111111%2F22222222-2222-2222-2222-222222222222%2F43",
        repository: {
          id: "22222222-2222-2222-2222-222222222222",
          name: "example-repo",
          project: { id: "11111111-1111-1111-1111-111111111111" },
        },
      });
    }
    if (method === "GET" && requestUrl.includes("/wit/workitems/303")) {
      return jsonResponse({ message: "accessToken=secret-value internal payload" }, 403);
    }
    return jsonResponse({ message: "unexpected synthetic request" }, 500);
  };

  try {
    const result = await toolCreatePR({
      source_branch: "feature/exemplo",
      target_branch: "develop",
      titulo: "corrige retorno parcial dos itens relacionados",
      resumo: "corrige de forma segura o retorno parcial dos itens relacionados",
      work_item_ids: [303],
      dry_run: false,
      confirm: true,
      reason: "validar retorno parcial sanitizado",
      requestedBy: "teste automatizado",
    });

    assert.equal(result.pullRequestId, 43);
    assert.equal(result.partial, true);
    assert.deepEqual(result.warnings, ["1 vínculo(s) de work item não foram aplicados."]);
    assert.deepEqual(result.workItemLinks.failed, [
      { id: 303, error: "A solicitação ao TFS falhou com status 403." },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /secret-value|internal payload/);

    const auditEntries = fs
      .readFileSync(auditPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(auditEntries.at(-1).status, "applied");
    assert.equal(auditEntries.at(-1).result.partial, true);
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(auditPath, { force: true });
  }
});
