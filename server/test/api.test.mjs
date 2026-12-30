import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildApp } from '../dist/app.js';
import { loadConfig, SERVER_VERSION } from '../dist/config.js';
import { scrub, scrubText } from '../dist/logging.js';

test('liveness answers 200 and echoes a well-formed request id only', async () => {
  const app = buildApp({ logger: false });
  try {
    const res = await app.inject({ method: 'GET', url: '/health/live', headers: { 'x-request-id': 'trace-abc.1' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'ok', version: SERVER_VERSION, requestId: 'trace-abc.1' });

    const bad = await app.inject({ method: 'GET', url: '/health/live', headers: { 'x-request-id': 'bad id with spaces' } });
    assert.equal(bad.statusCode, 200);
    assert.notEqual(bad.json().requestId, 'bad id with spaces');
    assert.match(bad.json().requestId, /^[0-9a-f-]{36}$/);
  } finally {
    await app.close();
  }
});

test('liveness advertises the server version and the configured client update policy', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(SERVER_VERSION, pkg.version, 'server version stays in sync with package.json');
  const policy = {
    desktop: { minVersion: '0.1.0', latestVersion: '0.2.0', downloadUrl: 'https://studio.example/downloads/desktop' },
    mobile: { minVersion: '0.1.0', latestVersion: '0.1.1' },
  };
  const app = buildApp({ logger: false, version: '1.2.3', clientPolicy: policy });
  try {
    const res = await app.inject({ method: 'GET', url: '/health/live', headers: { 'x-request-id': 'pol-1' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'ok', version: '1.2.3', requestId: 'pol-1', clientPolicy: policy });
  } finally {
    await app.close();
  }

  assert.equal(loadConfig({}).clientPolicy, undefined, 'no policy env vars means no advertised policy');
  const parsed = loadConfig({
    ACME_MIN_DESKTOP_VERSION: '0.1.0',
    ACME_LATEST_DESKTOP_VERSION: '0.2.0',
    ACME_DOWNLOAD_DESKTOP_URL: 'https://studio.example/downloads/desktop',
    ACME_MIN_MOBILE_VERSION: 'not-a-version',
    ACME_LATEST_MOBILE_VERSION: '0.3.0',
    ACME_DOWNLOAD_MOBILE_URL: 'javascript:alert(1)',
  });
  assert.deepEqual(parsed.clientPolicy, {
    desktop: { minVersion: '0.1.0', latestVersion: '0.2.0', downloadUrl: 'https://studio.example/downloads/desktop' },
    mobile: { latestVersion: '0.3.0' },
  }, 'malformed versions and non-http download links are dropped');
  assert.equal(loadConfig({ ACME_MIN_MOBILE_VERSION: 'bad' }).clientPolicy, undefined);
});

test('readiness reports not_configured, ok and unavailable explicitly', async () => {
  const bare = buildApp({ logger: false });
  try {
    const res = await bare.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().status, 'ready');
    assert.equal(res.json().checks.database, 'not_configured');
  } finally {
    await bare.close();
  }

  const okApp = buildApp({ logger: false, checkDatabase: async () => 'ok' });
  try {
    const res = await okApp.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().checks.database, 'ok');
  } finally {
    await okApp.close();
  }

  const downApp = buildApp({ logger: false, checkDatabase: async () => 'unavailable' });
  try {
    const res = await downApp.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().status, 'not_ready');
    assert.equal(res.json().checks.database, 'unavailable');
  } finally {
    await downApp.close();
  }
});

test('unknown routes and malformed JSON use the shared error envelope', async () => {
  const app = buildApp({ logger: false });
  try {
    const missing = await app.inject({ method: 'GET', url: '/v1/nope', headers: { 'x-request-id': 'req-404' } });
    assert.equal(missing.statusCode, 404);
    const body = missing.json();
    assert.equal(body.error.code, 'NOT_FOUND');
    assert.equal(body.error.requestId, 'req-404');
    assert.equal(body.error.message, 'route not found');

    const malformed = await app.inject({
      method: 'POST', url: '/health/live', headers: { 'content-type': 'application/json' }, payload: '{bad',
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.json().error.code, 'VALIDATION_FAILED');
    assert.ok(malformed.json().error.requestId);
  } finally {
    await app.close();
  }
});

test('openapi document is 3.1 and lists probes plus the error schema', async () => {
  const app = buildApp({ logger: false });
  try {
    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    assert.equal(res.statusCode, 200);
    const doc = res.json();
    assert.equal(doc.openapi, '3.1.0');
    assert.ok(doc.paths['/health/live']);
    assert.ok(doc.paths['/v1/projects/{projectId}/skill-presets']);
    assert.ok(doc.paths['/v1/projects/{projectId}/asset-candidates']);
    assert.ok(doc.paths['/v1/projects/{projectId}/asset-candidates/{artifactId}/adopt']);
    assert.ok(doc.paths['/v1/projects/{projectId}/batches/{batchId}/lineage']);
    assert.ok(doc.paths['/v1/artifacts/{artifactId}/impact']);
    assert.ok(doc.paths['/health/ready']);
    assert.ok(doc.paths['/v1/projects/{projectId}/quotes']);
    assert.ok(doc.paths['/v1/projects/{projectId}/budget/confirm']);
    assert.ok(doc.paths['/v1/projects/{projectId}/reservations/{reservationId}/settle']);
    assert.ok(doc.paths['/v1/projects/{projectId}/ledger']);
    assert.ok(doc.paths['/v1/projects/{projectId}/jobs']);
    assert.ok(doc.paths['/v1/jobs/{jobId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/jobs/{jobId}/cancel']);
    assert.ok(doc.paths['/v1/projects/{projectId}/jobs/{jobId}/reconcile']);
    assert.ok(doc.paths['/v1/admin/outbox']);
    assert.ok(doc.paths['/v1/auth/bootstrap']);
    assert.ok(doc.paths['/v1/auth/login']);
    assert.ok(doc.paths['/v1/auth/logout']);
    assert.ok(doc.paths['/v1/auth/me']);
    assert.ok(doc.paths['/v1/auth/pairing-codes']);
    assert.ok(doc.paths['/v1/auth/pairing-codes/{pairingId}']);
    assert.ok(doc.paths['/v1/auth/pairing/claim']);
    assert.ok(doc.paths['/v1/projects/{projectId}/review/candidates/{candidateId}/preview']);
    assert.ok(doc.paths['/v1/admin/users']);
    assert.ok(doc.paths['/v1/admin/users/{userId}/revoke-sessions']);
    assert.ok(doc.paths['/v1/projects']);
    assert.ok(doc.paths['/v1/projects/{projectId}/members']);
    assert.ok(doc.paths['/v1/projects/{projectId}/members/{userId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/events']);
    assert.ok(doc.paths['/v1/projects/{projectId}/files']);
    assert.ok(doc.paths['/v1/projects/{projectId}/files/{fileId}/content']);
    assert.ok(doc.paths['/v1/projects/{projectId}/episodes']);
    assert.ok(doc.paths['/v1/projects/{projectId}/episodes/{episodeId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/scenes']);
    assert.ok(doc.paths['/v1/projects/{projectId}/scenes/{sceneId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/script-revisions']);
    assert.ok(doc.paths['/v1/projects/{projectId}/script-revisions/{revisionId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/script-revisions/{revisionId}/paragraphs/{paragraphId}/usages']);
    assert.ok(doc.paths['/v1/projects/{projectId}/media-objects']);
    assert.ok(doc.paths['/v1/projects/{projectId}/media-objects/{mediaObjectId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/assets']);
    assert.ok(doc.paths['/v1/projects/{projectId}/assets/{assetId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/assets/{assetId}/revisions']);
    assert.ok(doc.paths['/v1/projects/{projectId}/asset-revisions/{revisionId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/shots']);
    assert.ok(doc.paths['/v1/projects/{projectId}/shots/{shotId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/shots/{shotId}/revisions']);
    assert.ok(doc.paths['/v1/projects/{projectId}/uploads']);
    assert.ok(doc.paths['/v1/projects/{projectId}/uploads/{uploadId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/uploads/{uploadId}/parts/{partNo}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/uploads/{uploadId}/complete']);
    assert.ok(doc.paths['/v1/projects/{projectId}/uploads/{uploadId}/abort']);
    assert.ok(doc.paths['/v1/projects/{projectId}/media-objects/{mediaObjectId}/derivatives']);
    assert.ok(doc.paths['/v1/projects/{projectId}/media-objects/{mediaObjectId}/derivatives/{derivativeId}/content']);
    assert.ok(doc.paths['/v1/admin/channels']);
    assert.ok(doc.paths['/v1/admin/channels/{channelId}/keys']);
    assert.ok(doc.paths['/v1/admin/channels/{channelId}/keys/rotate']);
    assert.ok(doc.paths['/v1/admin/channels/{channelId}/keys/disable']);
    assert.ok(doc.paths['/v1/admin/channels/{channelId}/key-audit']);
    assert.ok(doc.paths['/v1/admin/channels/{channelId}/rates']);
    assert.ok(doc.paths['/v1/admin/channels/{channelId}/rates/{version}']);
    assert.ok(doc.paths['/v1/admin/capabilities']);
    assert.ok(doc.paths['/v1/admin/channels/{channelId}/capabilities']);
    assert.ok(doc.paths['/v1/admin/capabilities/{capabilityId}']);
    assert.ok(doc.paths['/v1/admin/capabilities/{capabilityId}/status']);
    assert.ok(doc.paths['/v1/projects/{projectId}/policy']);
    assert.ok(doc.paths['/v1/projects/{projectId}/routes']);
    assert.ok(doc.paths['/v1/admin/route-classifications']);
    assert.ok(doc.components.schemas.ProjectPolicy);
    assert.ok(doc.components.schemas.ProjectPolicyDetail);
    assert.ok(doc.components.schemas.SetProjectPolicyRequest);
    assert.ok(doc.components.schemas.SetProjectPolicyResult);
    assert.ok(doc.components.schemas.RouteClassification);
    assert.ok(doc.components.schemas.RouteClassificationList);
    assert.ok(doc.components.schemas.ClassifyRouteRequest);
    assert.ok(doc.components.schemas.AllowedRoute);
    assert.ok(doc.components.schemas.AllowedRouteList);
    assert.ok(doc.paths['/v1/admin/skills']);
    assert.ok(doc.paths['/v1/admin/skills/import']);
    assert.ok(doc.paths['/v1/admin/skills/{releaseId}']);
    assert.ok(doc.paths['/v1/admin/skills/{releaseId}/status']);
    assert.ok(doc.paths['/v1/admin/skills/{releaseId}/audit']);
    assert.ok(doc.paths['/v1/admin/skill-grants']);
    assert.ok(doc.paths['/v1/admin/skill-grants/revoke']);
    assert.ok(doc.paths['/v1/admin/skill-pins']);
    assert.ok(doc.paths['/v1/admin/skill-pins/{projectId}/{packageId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/skills']);
    assert.ok(doc.paths['/v1/projects/{projectId}/skills/{packageId}']);
    assert.ok(doc.paths['/v1/projects/{projectId}/skill-plans']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/draft-validation']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/draft-attempts']);
    assert.ok(doc.paths['/v1/projects/{projectId}/locked-spans']);
    assert.ok(doc.paths['/v1/projects/{projectId}/locked-facts']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/shot-scope']);
    for (const name of ['DraftIssue', 'LockedDifference', 'LockedSpan', 'LockedSpanList', 'CreateLockedSpanRequest', 'LockedFact', 'LockedFactList', 'CreateLockedFactRequest', 'DraftValidationRequest', 'DraftAttempt', 'DraftAttemptList', 'DraftValidationResult', 'ConversationShotScope', 'ConversationShotScopeResult', 'SetConversationShotScopeRequest']) {
      assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    }
    for (const name of ['SkillRelease', 'SkillReleaseList', 'ImportSkillRequest', 'SkillStatusRequest', 'SkillGrant', 'SkillGrantList', 'SkillGrantResult', 'GrantSkillRequest', 'RevokeSkillGrantRequest', 'SkillPin', 'SkillPinList', 'SkillPinResult', 'PinSkillRequest', 'SkillUnpinResult', 'SkillAudit', 'SkillAuditList', 'VisibleSkillVersion', 'VisibleSkill', 'ProjectSkillList', 'CompiledSkillNode', 'CompiledSkillEdge', 'CompileIssue', 'CompiledSkillSelection', 'CompiledSkillShared', 'CompiledSkillPlan', 'CompileSkillPlanRequest', 'ShotOverride', 'ShotOverrideInput', 'CompileIssueProvider']) {
      assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    }
    assert.ok(doc.components.schemas.ErrorEnvelope);
    assert.equal(doc.components.schemas.Liveness.required.includes('version'), true);
    assert.ok(doc.components.schemas.ClientChannelPolicy);
    assert.ok(doc.components.schemas.User);
    assert.ok(doc.components.schemas.AuthResult);
    assert.ok(doc.components.schemas.ProjectMember);
    assert.ok(doc.components.schemas.ProjectEvent);
    assert.ok(doc.components.schemas.ProjectFile);
    assert.ok(doc.components.schemas.Quote);
    assert.ok(doc.components.schemas.BudgetSummary);
    assert.ok(doc.components.schemas.Job);
    assert.ok(doc.components.schemas.JobWithAttempts);
    assert.ok(doc.components.schemas.OutboxMessage);
    assert.ok(doc.components.schemas.Episode);
    assert.ok(doc.components.schemas.Scene);
    assert.ok(doc.components.schemas.ScriptRevision);
    assert.ok(doc.components.schemas.ScriptParagraph);
    assert.ok(doc.components.schemas.MediaObject);
    assert.ok(doc.components.schemas.Asset);
    assert.ok(doc.components.schemas.AssetRevision);
    assert.ok(doc.components.schemas.AssetRevisionDetail);
    assert.ok(doc.components.schemas.Shot);
    assert.ok(doc.components.schemas.ShotRevision);
    assert.ok(doc.components.schemas.ShotReference);
    assert.ok(doc.components.schemas.SourceSpan);
    assert.ok(doc.components.schemas.UploadSession);
    assert.ok(doc.components.schemas.UploadDetail);
    assert.ok(doc.components.schemas.UploadList);
    assert.ok(doc.components.schemas.PutUploadPartResult);
    assert.ok(doc.components.schemas.CompleteUploadResult);
    assert.ok(doc.components.schemas.AbortUploadResult);
    assert.ok(doc.components.schemas.MediaDerivative);
    assert.ok(doc.components.schemas.MediaDerivativeList);
    assert.ok(doc.components.schemas.CreateUploadRequest);
    assert.ok(doc.components.schemas.PutUploadPartRequest);
    assert.ok(doc.components.schemas.CreateMediaDerivativeRequest);
    for (const name of ['Channel', 'ChannelList', 'CreateChannelRequest', 'UpdateChannelRequest', 'ChannelKey', 'ChannelKeyResult', 'ChannelKeyList', 'SetChannelKeyRequest', 'RotateChannelKeyRequest', 'DisableChannelKeyRequest', 'KeyAuditEvent', 'KeyAuditList', 'RateItem', 'RateVersion', 'RateVersionList', 'PublishRateRequest', 'PublishRateResult', 'Capability', 'CapabilityList', 'CreateCapabilityRequest', 'UpdateCapabilityRequest', 'CapabilityStatusRequest']) {
      assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    }
    assert.ok(doc.paths['/v1/projects/{projectId}/conversations']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/archive']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/planning']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/messages']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/turns']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/turns/{turnId}']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/turns/{turnId}/cancel']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/events']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/plans']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/plans/{planId}/accept']);
    assert.ok(doc.paths['/v1/conversations/{conversationId}/tool-audit']);
    assert.ok(doc.paths['/v1/admin/agent/planning-config']);
    assert.ok(doc.paths['/v1/admin/agent/planning-config/audit']);
    assert.ok(doc.paths['/v1/projects/{projectId}/asset-governance']);
    assert.ok(doc.paths['/v1/projects/{projectId}/image-capabilities']);
    assert.ok(doc.paths['/v1/projects/{projectId}/image-generations']);
    assert.ok(doc.paths['/v1/projects/{projectId}/image-generations/{generationId}']);
    for (const name of ['ImageCapabilityParameters', 'VerifiedImageRoute', 'ImageCapabilityList', 'ImageRouteInput', 'CreateImageGenerationRequest', 'ImageCandidate', 'ImageGeneration', 'ImageGenerationList']) {
      assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    }
    assert.ok(doc.paths['/v1/projects/{projectId}/job-charges']);
    assert.ok(doc.paths['/v1/projects/{projectId}/jobs/{jobId}/charge']);
    assert.ok(doc.paths['/v1/projects/{projectId}/jobs/{jobId}/cancel-upstream']);
    for (const name of ['JobCharge', 'JobChargeList', 'CancelUpstreamResult']) {
      assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    }
    assert.ok(doc.components.schemas.CreateChannelRequest.properties.protocol.enum.includes('ark_video'));
    assert.ok(doc.components.schemas.Job.properties.channelId);
    assert.ok(doc.components.schemas.Job.properties.usage);
    for (const p of ['/v1/admin/contracts/definitions', '/v1/admin/contracts/matrix', '/v1/admin/contracts/runs', '/v1/admin/contracts/runs/{runId}', '/v1/admin/channels/{channelId}/contracts/run']) {
      assert.ok(doc.paths[p], 'missing path ' + p);
    }
    for (const name of ['ContractCase', 'ContractRun', 'ContractRunList', 'ContractComboStatus', 'ContractMatrixRow', 'ContractMatrix', 'ContractOperationDefinition', 'ContractDefinitions', 'RunContractRequest', 'RunContractResult']) {
      assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    }
    for (const p of ['/v1/projects/{projectId}/pro-shots', '/v1/projects/{projectId}/shots/{shotId}/adoption']) assert.ok(doc.paths[p], 'missing path ' + p);
    for (const name of ['ShotAdoption', 'ShotCandidate', 'ShotAdoptionGeneration', 'ShotAdoptionCounts', 'ShotAdoptionState', 'ProShotState', 'ProShotList', 'AdoptCandidateRequest', 'AdoptCandidateResult']) assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    for (const p of ['/v1/projects/{projectId}/cut', '/v1/projects/{projectId}/cut/revisions', '/v1/projects/{projectId}/cut/revisions/{revisionId}', '/v1/projects/{projectId}/cut/revisions/{revisionId}/srt', '/v1/projects/{projectId}/cut/revisions/{revisionId}/manifest']) assert.ok(doc.paths[p], 'missing path ' + p);
    for (const name of ['CutClip', 'CutCue', 'CutRevision', 'CutRevisionSummary', 'CutState', 'CutClipInput', 'CutCueInput', 'CreateCutRevisionRequest', 'MediaManifestClip', 'MediaManifestCue', 'MediaManifest']) assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    for (const p of ['/v1/projects/{projectId}/renders', '/v1/projects/{projectId}/renders/{renderId}', '/v1/projects/{projectId}/renders/{renderId}/outputs/{outputId}/content']) assert.ok(doc.paths[p], 'missing path ' + p);
    for (const name of ['Render', 'RenderOutput', 'RenderReport', 'RenderSummary', 'RenderList', 'CreateRenderRequest']) assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    for (const p of ['/v1/projects/{projectId}/review', '/v1/projects/{projectId}/shots/{shotId}/review-assignments', '/v1/projects/{projectId}/review/annotations', '/v1/projects/{projectId}/shots/{shotId}/review-decisions', '/v1/notifications', '/v1/notifications/{notificationId}/read', '/v1/notifications/read-all']) assert.ok(doc.paths[p], 'missing path ' + p);
    for (const name of ['ReviewAssignment', 'ReviewAnnotation', 'ReviewDecision', 'ShotReviewSummary', 'CandidateReviewSummary', 'ProjectReviewState', 'AssignReviewerRequest', 'AssignReviewerResult', 'CreateReviewAnnotationRequest', 'CreateReviewAnnotationResult', 'DecideReviewRequest', 'DecideReviewResult', 'Notification', 'NotificationList', 'MarkNotificationReadResult', 'MarkAllNotificationsReadResult']) assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    assert.ok(doc.components.schemas.CreateImageGenerationRequest.properties.shotId);
    assert.ok(doc.paths['/v1/projects/{projectId}/assets/{assetId}/governance']);
    assert.ok(doc.paths['/v1/projects/{projectId}/assets/{assetId}/revisions/{revisionId}/license']);
    assert.ok(doc.paths['/v1/projects/{projectId}/assets/{assetId}/revisions/{revisionId}/finalize']);
    for (const name of ['EffectiveAssetLicense', 'AssetLicenseChange', 'AssetLicenseChangeRecord', 'AssetFinalization', 'AssetGovernanceRevision', 'AssetGovernanceView', 'AssetGovernanceSummary', 'AssetGovernanceList', 'SetAssetLicenseRequest', 'FinalizeAssetRevisionRequest']) {
      assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    }
    for (const p of ['/v1/projects/{projectId}/assets/{assetId}/setting-card', '/v1/projects/{projectId}/assets/{assetId}/impact', '/v1/projects/{projectId}/asset-locks', '/v1/projects/{projectId}/assets/{assetId}/lock', '/v1/projects/{projectId}/assets/{assetId}/unlock', '/v1/projects/{projectId}/repair-plans', '/v1/projects/{projectId}/repair-plans/{planId}', '/v1/projects/{projectId}/artifact-versions']) assert.ok(doc.paths[p], 'missing path ' + p);
    for (const name of ['CreateRepairPlanRequest', 'AssetLock', 'AssetLockList', 'LockAssetRequest', 'UnlockAssetRequest', 'ContinuityShot', 'ContinuitySettingCard', 'ImpactPreviewShot', 'ImpactPreview', 'RepairPlanNode', 'RepairPlan', 'RepairPlanList', 'ArtifactVersion', 'ArtifactVersionList']) assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    for (const name of ['Conversation', 'ConversationList', 'ConversationCreateRequest', 'ConversationTurn', 'ConversationTurnList', 'TurnSubmission', 'TurnSubmissionResponse', 'ConversationMessage', 'ConversationMessageList', 'ConversationEvent', 'ConversationEventPage', 'ConversationPlan', 'ConversationPlanList', 'ToolAudit', 'ToolAuditList', 'PlanningPreflight', 'PlanningConfigEnvelope', 'PlanningConfig', 'PlanningConfigUpdate', 'PlanningConfigAuditList']) {
      assert.ok(doc.components.schemas[name], 'missing schema ' + name);
    }
    assert.ok(doc.components.schemas.ProjectSummary.properties.egressPolicy);
    assert.ok(doc.components.schemas.Quote.properties.policyVersion);
    assert.ok(doc.components.schemas.QuoteItemRecord.properties.routeClassificationId);
    assert.ok(doc.components.schemas.ErrorEnvelope.properties.error.properties.code.enum.includes('PAYLOAD_TOO_LARGE'));
    assert.ok(doc.components.schemas.ErrorEnvelope.properties.error.properties.code.enum.includes('CHECKSUM_MISMATCH'));
  } finally {
    await app.close();
  }
});

test('actual request logs are scrubbed: no bearer token, api key, cookie, csrf token, pairing code or prompt text reaches the sink', async () => {
  const lines = [];
  const app = buildApp({ logger: true, logLevel: 'info', logSink: { write(line) { lines.push(line); } } });
  app.get('/v1/_probe', async (request) => {
    request.log.info(
      {
        headers: request.headers,
        prompt: '完整提示词正文',
        signedUrl: 'https://cdn.example.com/a.mp4?X-Amz-Signature=deadbeef',
        pairingCode: 'PAIR99',
        csrfToken: 'csrf-secret-token',
        raw: 'Cookie: acme_session=cookie-session-secret; theme=dark',
      },
      'probe log line',
    );
    return { ok: true };
  });
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/_probe?token=querysecret&sig=querysig&code=PAIR99',
      headers: {
        authorization: 'Bearer super-secret-token',
        'x-api-key': 'sk-abcdefghijklmnopqrstuvwxyz',
        'x-csrf-token': 'csrf-secret-token',
        cookie: 'acme_session=cookie-session-secret; theme=dark',
      },
    });
    assert.equal(res.statusCode, 200);
    assert.ok(lines.length >= 2, 'expected request completion and probe log lines');
    const all = lines.join('\n');
    assert.ok(!all.includes('super-secret-token'), 'bearer token leaked into logs');
    assert.ok(!all.includes('sk-abcdefghijklmnopqrstuvwxyz'), 'api key leaked into logs');
    assert.ok(!all.includes('完整提示词正文'), 'prompt text leaked into logs');
    assert.ok(!all.includes('deadbeef') && !all.includes('querysecret') && !all.includes('querysig'), 'signed URL secrets leaked into logs');
    assert.ok(!all.includes('csrf-secret-token'), 'csrf token leaked into logs');
    assert.ok(!all.includes('cookie-session-secret'), 'session cookie value leaked into logs');
    assert.ok(!all.includes('PAIR99'), 'pairing claim code leaked into logs');
    assert.ok(all.includes('/v1/_probe'), 'expected route in log');
  } finally {
    await app.close();
  }
});

test('the default logger path (no injected sink) also writes scrubbed lines to stdout', async () => {
  const captured = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    captured.push(String(chunk));
    return originalWrite(chunk, ...rest);
  };
  const app = buildApp({ logger: true, logLevel: 'info' });
  app.get('/v1/_default-probe', async (request) => {
    request.log.info({ prompt: '默认日志流里的提示词', authorization: 'Bearer stdout-secret' }, 'default stream line');
    return { ok: true };
  });
  try {
    const res = await app.inject({ method: 'GET', url: '/v1/_default-probe' });
    assert.equal(res.statusCode, 200);
    const all = captured.join('');
    assert.ok(all.includes('/v1/_default-probe') || all.includes('default stream line'), 'expected default logger output');
    assert.ok(!all.includes('默认日志流里的提示词'), 'prompt text leaked to default stdout stream');
    assert.ok(!all.includes('stdout-secret'), 'bearer token leaked to default stdout stream');
  } finally {
    process.stdout.write = originalWrite;
    await app.close();
  }
});

test('log scrubbing removes bearer tokens, api keys, signed URLs and prompt fields', () => {
  assert.equal(scrubText('Authorization: Bearer abc.def-123'), 'Authorization: Bearer [redacted]');
  assert.equal(scrubText('key sk-abcdefghijklmnopqrstuvwxyz'), 'key [redacted-key]');
  assert.equal(scrubText('https://cdn.example.com/a.mp4?X-Amz-Signature=deadbeef&x=1'), '[redacted-url]');
  assert.equal(scrubText('https://cdn.example.com/a.mp4?token=abc'), '[redacted-url]');
  assert.equal(scrubText('Cookie: acme_session=abc123; theme=dark'), 'Cookie: acme_session=[redacted]; theme=dark');
  assert.equal(scrubText('x-csrf-token: csrf-123'), 'x-csrf-token: [redacted]');
  assert.equal(scrubText('GET /v1/auth/pairing/claim?code=PAIR99&limit=5'), 'GET /v1/auth/pairing/claim?code=[redacted]&limit=5');
  assert.equal(scrubText('Authorization: Basic dXNlcjpwYXNz'), 'Authorization: Basic [redacted]');
  assert.deepEqual(scrub({ pairingCode: 'PAIR99', csrfToken: 'c', statusCode: 200, ok: 'plain' }), {
    pairingCode: '[redacted]', csrfToken: '[redacted]', statusCode: 200, ok: 'plain',
  });

  const cleaned = scrub({
    headers: { authorization: 'Bearer secret', 'x-api-key': 'k' },
    prompt: '完整提示词正文',
    nested: { token: 't', signedUrl: 'https://x.test/f?sig=1', ok: 'plain' },
  });
  assert.deepEqual(cleaned, {
    headers: { authorization: '[redacted]', 'x-api-key': '[redacted]' },
    prompt: '[redacted]',
    nested: { token: '[redacted]', signedUrl: '[redacted]', ok: 'plain' },
  });
});
