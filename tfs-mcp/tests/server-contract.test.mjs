import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("publishes the complete safe tool contract", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["index.js"],
    cwd: process.cwd(),
    stderr: "pipe",
    env: {
      ...process.env,
      TFS_MCP_LOAD_DOTENV: "false",
      TFS_MCP_CONFIG_FILE: "./tests/fixtures/absent-config.json",
      TFS_URL: "https://tfs.example.com",
      TFS_COLLECTION: "ExampleCollection",
      TFS_PROJECT: "ExampleProject",
      TFS_DELIVERY_COMMIT_PREFIX: '#{work_item_id}: ',
    },
  });
  const client = new Client(
    { name: "tfs-contract-test", version: "1.0.0" },
    { capabilities: {} },
  );
  try {
    await client.connect(transport);
    assert(client.getInstructions().includes('#{work_item_id}: '));
    assert(client.getInstructions().includes('preserve board position'));
    const { tools } = await client.listTools();
    assert.equal(tools.length, 43);
    const vote = tools.find(tool => tool.name === "tfs_set_pr_vote");
    assert.deepEqual(vote.inputSchema.properties.decision.enum, ["approve", "reject", "waiting_for_author"]);
    assert.equal(vote.annotations.readOnlyHint, false);
    const names = new Set(tools.map((tool) => tool.name));
    for (const name of ["tfs_create_pr", "tfs_update_pr"]) {
      const schema = tools.find(tool => tool.name === name).inputSchema;
      assert.equal(schema.properties.isDraft.type, "boolean");
      assert.equal(schema.required.includes("isDraft"), false);
      assert.equal(schema.properties.isDraft.default, undefined);
    }
    const updatePrSchema = tools.find(tool => tool.name === "tfs_update_pr").inputSchema;
    assert.deepEqual(updatePrSchema.required, ["id"]);
    assert.deepEqual(updatePrSchema.anyOf[0].required, ["titulo", "resumo"]);
    assert.deepEqual(updatePrSchema.anyOf[1].required, ["isDraft"]);
    assert.deepEqual(updatePrSchema.anyOf[1].not.anyOf.map(option => option.required[0]),
      ["titulo", "resumo", "alteracoes", "validacoes", "work_item_ids"]);
    assert.deepEqual(tools.find(tool => tool.name === "tfs_create_pr").inputSchema.required,
      ["source_branch", "target_branch", "titulo", "resumo"]);
    assert(names.has('tfs_prepare_pr_delivery'));
    assert(names.has('tfs_publish_pr_delivery'));
    assert.equal(tools.find((tool) => tool.name === 'tfs_prepare_pr_delivery').annotations.readOnlyHint, true);
    assert.equal(tools.find((tool) => tool.name === 'tfs_publish_pr_delivery').annotations.idempotentHint, false);
    assert(names.has("tfs_doctor"));
    assert(names.has("tfs_list_collections"));
    assert(names.has("tfs_list_projects"));
    assert(names.has("tfs_saved_queries"));
    assert(names.has("tfs_pipeline_upsert"));
    assert(names.has("tfs_branch_policy_upsert"));
    assert(names.has("tfs_policy_list"));
    assert(names.has("tfs_status_policy_upsert"));
    assert(names.has("tfs_build_validation_toggle"));
    assert(names.has("tfs_pipeline_queue"));
    const pipelineUpsert = tools.find(tool => tool.name === "tfs_pipeline_upsert");
    assert.deepEqual(
      pipelineUpsert.inputSchema.properties.ci_trigger_mode.enum,
      ["preserve", "yaml", "disabled"],
    );
    assert.equal(pipelineUpsert.inputSchema.properties.ci_trigger_mode.default, "preserve");
    assert.equal(pipelineUpsert.inputSchema.properties.dry_run.default, true);
    assert(pipelineUpsert.inputSchema.properties.confirm);

    const branchPolicyUpsert = tools.find(tool => tool.name === "tfs_branch_policy_upsert");
    assert.equal(branchPolicyUpsert.inputSchema.properties.branch_match_kind.default, "exact");
    assert.equal(branchPolicyUpsert.inputSchema.properties.enabled.default, true);
    assert.equal(branchPolicyUpsert.inputSchema.properties.blocking.default, true);
    assert.equal(branchPolicyUpsert.inputSchema.properties.manual_queue_only.default, false);
    assert.equal(branchPolicyUpsert.inputSchema.properties.queue_on_source_update_only.default, false);
    assert.equal(branchPolicyUpsert.inputSchema.properties.allow_cross_repository.default, false);
    for (const property of ["repository", "branch", "build_definition_name", "display_name"]) {
      assert.equal(branchPolicyUpsert.inputSchema.properties[property].minLength, 1);
    }
    assert.equal(branchPolicyUpsert.inputSchema.properties.build_definition_id.type, "integer");
    assert.equal(branchPolicyUpsert.inputSchema.properties.build_definition_id.minimum, 1);
    assert.equal(branchPolicyUpsert.inputSchema.properties.valid_duration.type, "integer");
    assert.equal(branchPolicyUpsert.inputSchema.properties.valid_duration.default, 0);
    assert.equal(branchPolicyUpsert.inputSchema.properties.dry_run.default, true);
    assert(branchPolicyUpsert.inputSchema.properties.confirm);
    assert.equal(branchPolicyUpsert.annotations.readOnlyHint, false);
    assert.equal(branchPolicyUpsert.annotations.idempotentHint, true);
    assert.equal(branchPolicyUpsert.annotations.destructiveHint, true);
    assert.deepEqual(
      branchPolicyUpsert.outputSchema.required,
      ["correlationId", "dryRun", "willMutate"],
    );

    const missingBuildDefinition = await client.callTool({
      name: "tfs_branch_policy_upsert",
      arguments: { branch: "develop" },
    });
    assert.equal(missingBuildDefinition.isError, true);
    assert.match(missingBuildDefinition.content[0].text, /nenhum formato aceito/i);

    const pipelineQueue = tools.find(tool => tool.name === "tfs_pipeline_queue");
    assert.equal(pipelineQueue.inputSchema.properties.dry_run.default, false);
    for (const name of ["tfs_work_item_create", "tfs_update_work_item", "tfs_create_pr", "tfs_update_pr", "tfs_add_pr_comment"]) {
      assert.equal(tools.find(tool => tool.name === name).inputSchema.properties.dry_run.default, false, `${name} defaults to direct execution`);
    }
    for (const name of ["tfs_update_work_item", "tfs_update_issue_analysis", "tfs_update_pr"]) {
      assert.equal(tools.find(tool => tool.name === name).annotations.destructiveHint, false, `${name} is a routine remote write`);
    }
    for (const confirmationField of [
      "confirm",
      "reason",
      "requestedBy",
      "requested_by",
      "confirm_high_impact",
    ]) {
      assert.equal(pipelineQueue.inputSchema.properties[confirmationField], undefined);
    }
    assert.equal(pipelineQueue.annotations.readOnlyHint, false);
    assert.equal(pipelineQueue.annotations.idempotentHint, false);
    assert.equal(pipelineQueue.annotations.destructiveHint, false);
    for (const tool of tools) {
      assert.equal(tool.inputSchema.properties.collection.type, "string");
      assert.equal(tool.inputSchema.properties.project.type, "string");
      assert.equal(tool.inputSchema?.additionalProperties, false, `${tool.name} input must be strict`);
      assert.equal(tool.outputSchema?.type, "object", `${tool.name} output must be structured`);
      assert.equal(typeof tool.annotations?.readOnlyHint, "boolean", `${tool.name} readOnlyHint`);
      assert.equal(typeof tool.annotations?.destructiveHint, "boolean", `${tool.name} destructiveHint`);
      assert.equal(typeof tool.annotations?.idempotentHint, "boolean", `${tool.name} idempotentHint`);
    }

    const strictResult = await client.callTool({
      name: "tfs_saved_queries",
      arguments: { unexpected: true },
    });
    assert.equal(strictResult.isError, true);
    assert.match(strictResult.content[0].text, /unexpected.*nao e permitido/i);

    const scopedQueries = await client.callTool({
      name: "tfs_saved_queries",
      arguments: { collection: "OtherCollection", project: "ExampleProject" },
    });
    assert.notEqual(scopedQueries.isError, true);

    const mismatchedUrl = await client.callTool({
      name: "tfs_wiki",
      arguments: {
        action: "read",
        collection: "ExampleCollection",
        project: "ExampleProject",
        url: "https://tfs.example.com/OtherCollection/ExampleProject/_wiki/wikis/example",
      },
    });
    assert.equal(mismatchedUrl.isError, true);
    assert.match(mismatchedUrl.content[0].text, /collection da URL difere/);
  } finally {
    await client.close().catch(() => {});
  }
});
