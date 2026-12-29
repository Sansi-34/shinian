import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from 'fastify';
import { z } from 'zod';
import { sqlite } from '../db/db';
import { draftFromAttempt, ExperienceHttpError } from './experienceService';
import { createTopic, TopicHttpError } from './topicService';
import * as plans from './planService';
import * as knowledge from './knowledgeService';
import * as ai from './workspaceAi';
import * as practice from './practiceService';
import { empty, idParams, resourceId, revision, route, timeMs, WorkspaceError } from './workspaceApi';
import { buildOpenApiPaths, catalogStats, setOperation } from './apiCatalog';
import { buildContext, contextPayload } from './contextEngine';
import * as resources from './resourceService';
import * as companion from './companion';
import * as intentRouter from './intentRouter';
import * as workspaceSettings from './workspaceSettings';
import * as conversations from './conversationService';
import * as conversationTurn from './conversationTurn';
import * as diaries from './diaryService';
import * as sampleSeed from './sampleSeedService';
import * as dailyPlanner from './dailyPlannerService';
import * as dailyBrief from './dailyBriefService';
import * as webAccess from './webAccessService';

const id = (req: FastifyRequest) => idParams.parse(req.params).id;

function responseSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  const response = reply.raw;
  if (response.destroyed) controller.abort();
  else response.once('close', () => {
    if (!response.writableEnded) controller.abort();
  });
  return controller.signal;
}
const relationId = z.strictObject({ id: z.string().regex(/^[a-zA-Z0-9_:-]{1,220}$/) });
const topicFromCapture = z.strictObject({
  title: z.string().trim().min(1).max(120),
  exploringQuestion: z.string().trim().max(1000).optional(),
  continueNote: z.string().trim().max(1000).optional(),
  description: z.string().trim().max(1000).optional(),
  category: z.string().trim().max(1000).optional(),
  operationId: z.string().trim().min(1).max(200),
});
const dates = { createdAt: timeMs, updatedAt: timeMs };
const history = z.object({
  topicId: resourceId.nullable(), revision, status: plans.planStatus, createdAt: timeMs, content: plans.planContent,
});
const plan = history.extend({ id: resourceId, updatedAt: timeMs });
const draft = z.object({
  id: resourceId, targetPlanId: resourceId.nullable(), targetRevision: revision.nullable(),
  topicId: resourceId.nullable(), status: z.enum(['pending', 'deferred', 'accepted', 'rejected', 'expired']),
  content: plans.planContent, revision, acceptedPlanId: resourceId.nullable(),
  acceptedPlanRevision: revision.nullable(),
  // 这条建议依据的真实记录快照；旧数据为空数组。
  sources: z.array(z.object({
    ref: z.string(), title: z.string(), excerpt: z.string(), revision,
    href: z.string().nullable(), basis: z.string(), sourceRef: z.string().optional().nullable(),
  })),
  ...dates, expiresAt: timeMs,
});
const stepParams = z.strictObject({ id: resourceId, stepId: resourceId });
const planStepView = z.object({
  id: resourceId, title: z.string(), description: z.string().nullable(),
  estimatedMinutes: z.number().nullable(), dependsOn: z.array(z.string()), optional: z.boolean(),
  position: z.number().int(), status: z.enum(['open', 'done', 'skipped']),
  decidedAt: timeMs.nullable(), decidedRevision: revision.nullable(),
  decisionNote: z.string().nullable(), linkedAttemptId: resourceId.nullable(),
  attempts: z.array(z.object({
    id: resourceId, stepId: resourceId, state: z.string(),
    resultText: z.string().nullable(), createdAt: timeMs,
  })),
});
const memory = z.object({
  id: resourceId,
  kind: knowledge.memoryKind,
  title: z.string().nullable(),
  content: z.string(),
  status: z.enum(['candidate', 'active', 'superseded', 'disabled', 'expired']),
  scope: z.enum(['global', 'topic']),
  topicId: resourceId.nullable(),
  verificationStatus: z.enum(['unverified', 'user_confirmed']),
  sourceType: z.enum(['user', 'ai_extracted', 'business_record']),
  sourceRef: z.string(),
  validFrom: timeMs.nullable(),
  validUntil: timeMs.nullable(),
  supersedesId: resourceId.nullable(),
  enabled: z.boolean(),
  revision,
  sources: z.array(z.object({
    sourceEntityType: z.string(), sourceEntityId: z.string(),
    sourceVersion: revision.nullable(), sourceExcerpt: z.string().nullable(), createdAt: timeMs,
    /** DESKTOP-003B：来源实体是否仍存在（missing = 原始记录已删除，来源不可再核）。 */
    status: z.enum(['live', 'missing']).optional(),
  })),
  /** DESKTOP-003B：取代这条记忆的新记忆（旧记忆保留为 superseded，不覆盖历史）。 */
  replacedBy: z.object({ id: resourceId, content: z.string(), status: z.string() }).nullable().optional(),
  /** DESKTOP-003B：敏感类目标记（只给类目名，界面据此提示）。 */
  sensitivity: z.object({
    sensitive: z.boolean(),
    categories: z.array(z.string()),
    labels: z.array(z.string()),
  }).optional(),
  ...dates,
});
const relation = z.object({
  id: z.string(), sourceRef: knowledge.nodeRef, targetRef: knowledge.nodeRef,
  type: z.string(), origin: z.enum(['user', 'system', 'ai']), basis: z.string(),
  status: z.enum(['pending', 'confirmed', 'rejected']), revision, ...dates,
});
const reference = z.object({
  ref: ai.contextRef, title: z.string(), excerpt: z.string(), revision, href: z.string().nullable(),
  basis: z.enum(['record', 'model_inference', 'model_observation', 'user_confirmed', 'external']), sourceRef: knowledge.nodeRef.optional(),
});
const attempt = z.object({
  id: resourceId, captureId: resourceId.nullable(), topicId: resourceId.nullable(), planId: resourceId.nullable(),
  planStepId: resourceId.nullable(), planRevision: revision.nullable(), step: z.string(),
  state: practice.practiceCreate.shape.state.unwrap(), revision, ...dates,
  resultText: z.string().nullable(), outcome: z.string().nullable(), observedAt: timeMs.nullable(),
  actionDescription: z.string().nullable(), problems: z.string().nullable(),
  openQuestions: z.string().nullable(), followUp: z.string().nullable(),
  sourceUrl: z.string().nullable(), origin: z.string(), estimatedMinutes: z.number().nullable(),
  sourceReviewId: z.string().nullable(), sourceExperienceIndex: z.number().nullable(),
  sourceAttemptId: z.string().nullable(), sourceAttemptRevision: z.number().nullable(),
  sourceResearchId: z.string().nullable(), sourceResearchExperimentIndex: z.number().nullable(),
  researchSuggestedJson: z.string().nullable(), researchSourceIdsJson: z.string().nullable(),
  evidence: z.array(z.object({ label: z.string(), url: z.url() })),
});
const paged = (item: z.ZodType) => z.object({
  items: z.array(item), limit: z.number().int(), offset: z.number().int(), nextOffset: z.number().int().nullable(),
});
const replayed = z.boolean();
const planCommand = z.object({ plan, replayed });
const draftCommand = z.object({ draft, plan: plan.nullable(), replayed });
const ok = z.object({ ok: z.literal(true) });
const problem = z.looseObject({ error: z.string() });

function jsonSchema(type: z.ZodType) {
  const { $schema: _, ...schema } = z.toJSONSchema(type, { io: 'input', unrepresentable: 'any' });
  return schema;
}

export function registerWorkspaceRoutes(app: FastifyInstance) {
  const paths: Record<string, Record<string, unknown>> = {};
  const bind = (
    method: HTTPMethods, path: string, summary: string,
    contract: {
      body?: z.ZodType; params?: z.ZodObject; query?: z.ZodObject; result: z.ZodType; creates?: boolean;
      errors?: Record<string, string>;
    },
    handler: (request: FastifyRequest, reply: FastifyReply) => unknown,
  ) => {
    const url = path.replace(/:([a-zA-Z]+)/g, '{$1}');
    const params = contract.params ?? (path.includes(':id') ? idParams : empty);
    const json = (schema: z.ZodType) => ({ 'application/json': { schema: jsonSchema(schema) } });
    const parametersFor = (type: z.ZodObject, location: 'query' | 'path') =>
      Object.entries(type.shape as Record<string, z.ZodType>).map(([name, schema]) => ({
        name, in: location, required: location === 'path' || !schema.isOptional(), schema: jsonSchema(schema),
      }));
    const errors = { '400': 'Invalid request', '401': 'Session required', '403': 'Host or origin rejected',
      '404': 'Resource missing', '409': 'Conflict or AI configuration required', '500': 'Internal failure', ...contract.errors };
    (paths[url] ??= {})[method.toLowerCase()] = {
      summary,
      parameters: [...parametersFor(params, 'path'), ...parametersFor(contract.query ?? empty, 'query')],
      ...(contract.body ? { requestBody: { required: true, content: json(contract.body) } } : {}),
      responses: {
        '200': { description: 'Success', content: json(contract.result) },
        ...(contract.creates ? { '201': { description: 'Created', content: json(contract.result) } } : {}),
        ...Object.fromEntries(Object.entries(errors).map(([code, description]) =>
          [code, { description, content: json(problem) }])),
      },
    };
    route(app, method, path, handler);
  };

  bind('GET', '/api/plans', 'List plans', { query: plans.planList, result: paged(plan) },
    (req) => plans.listPlans(plans.planList.parse(req.query)));
  bind('POST', '/api/plans', 'Create a manual plan', { body: plans.planCreate, result: planCommand, creates: true },
    (req, reply) => {
      const result = plans.createPlan(plans.planCreate.parse(req.body));
      return reply.code(result.replayed ? 200 : 201).send(result);
    });
  bind('GET', '/api/plans/:id', 'Get the current plan', { result: z.object({ plan }) },
    (req) => ({ plan: plans.getPlan(id(req)) }));
  bind('PATCH', '/api/plans/:id', 'Save a new plan revision', { body: plans.planEdit, result: planCommand },
    (req) => plans.editPlan(id(req), plans.planEdit.parse(req.body)));
  bind('POST', '/api/plans/:id/transition', 'Change plan status', { body: plans.planTransition, result: planCommand },
    (req) => plans.transitionPlan(id(req), plans.planTransition.parse(req.body)));
  bind('DELETE', '/api/plans/:id', 'Delete a plan and its versions', { body: plans.revisionOnly, result: ok },
    (req) => {
      plans.deletePlan(id(req), plans.revisionOnly.parse(req.body).revision);
      return { ok: true };
    });
  bind('GET', '/api/plans/:id/versions', 'List plan revisions', { query: plans.historyList, result: paged(history) },
    (req) => plans.listPlanHistory(id(req), plans.historyList.parse(req.query)));

  // 步骤正文在计划版本快照里；这两个接口只负责“用户对步骤做了什么决定”与派生进度。
  bind('GET', '/api/plans/:id/steps', 'List plan steps with user-confirmed progress', {
    result: z.object({
      planId: resourceId, revision, status: plans.planStatus, steps: z.array(planStepView),
    }),
  }, (req) => plans.planSteps(id(req)));
  bind('POST', '/api/plans/:id/steps/:stepId/decision', 'Mark a step done, skipped or reopened', {
    params: stepParams, body: plans.stepDecision, result: z.object({ step: planStepView, replayed }),
  }, (req) => {
    // stepParams 是 strictObject，不能用只认 id 的 id(req)。
    const { id: planId, stepId } = stepParams.parse(req.params);
    return plans.decideStep(planId, stepId, plans.stepDecision.parse(req.body));
  });

  const providerErrors = { '502': 'Model request failed or returned invalid output', '504': 'Provider timed out' };
  bind('POST', '/api/ai/plan-drafts', 'Generate a plan proposal', {
    body: ai.planDraftInput,
    result: z.object({ draft: draft.nullable(), questions: z.array(z.string()).nullable(), replayed }),
    creates: true, errors: providerErrors,
  }, async (req, reply) => {
    const result = await ai.generatePlanDraft(req.session.accountId!, ai.planDraftInput.parse(req.body), responseSignal(reply));
    // 只反问了缺失信息、没有生成草案时，仍然是 200 而不是 201。
    return reply.code(result.replayed || !result.draft ? 200 : 201).send(result);
  });
  bind('GET', '/api/plan-drafts', 'List plan proposals', { query: plans.draftList, result: paged(draft) },
    (req) => plans.listDrafts(plans.draftList.parse(req.query)));
  bind('GET', '/api/plan-drafts/:id', 'Get a plan proposal', { result: z.object({ draft }) },
    (req) => ({ draft: plans.getDraft(id(req)) }));
  bind('PATCH', '/api/plan-drafts/:id', 'Edit proposed content', { body: plans.draftEdit, result: z.object({ draft }) },
    (req) => ({ draft: plans.editDraft(id(req), plans.draftEdit.parse(req.body)) }));
  bind('DELETE', '/api/plan-drafts/:id', 'Delete a plan proposal', { body: plans.revisionOnly, result: ok },
    (req) => {
      plans.deleteDraft(id(req), plans.revisionOnly.parse(req.body).revision);
      return { ok: true };
    });
  bind('POST', '/api/plan-drafts/:id/accept', 'Confirm exactly the submitted plan content',
    { body: plans.draftAccept, result: draftCommand },
    (req) => plans.decideDraft(id(req), 'accepted', plans.draftAccept.parse(req.body)));
  // save 与 defer 同义（都走 deferred），保留两个名字以贴合不同前端习惯。
  for (const [action, status] of [['defer', 'deferred'], ['save', 'deferred'], ['reject', 'rejected']] as const) {
    bind('POST', `/api/plan-drafts/:id/${action}`, `Set proposal status to ${status}`,
      { body: plans.draftDecision, result: draftCommand },
      (req) => plans.decideDraft(id(req), status, plans.draftDecision.parse(req.body)));
  }

  bind('GET', '/api/attempts', 'List practice records', { query: practice.practiceList, result: paged(attempt) },
    (req) => practice.listPractices(practice.practiceList.parse(req.query)));
  bind('POST', '/api/attempts', 'Record independent or linked practice',
    { body: practice.practiceCreate, result: z.object({ attempt, replayed }), creates: true },
    (req, reply) => {
      const result = practice.createPractice(practice.practiceCreate.parse(req.body));
      return reply.code(result.replayed ? 200 : 201).send(result);
    });
  bind('PATCH', '/api/attempts/:id/details', 'Edit practice notes and evidence links', {
    body: practice.practiceEdit, result: z.object({ attempt }),
  }, (req) => ({ attempt: practice.editPractice(id(req), practice.practiceEdit.parse(req.body)) }));

  bind('GET', '/api/memories', 'List personal memories', { query: knowledge.memoryList, result: paged(memory) },
    (req) => knowledge.listMemories(knowledge.memoryList.parse(req.query)));
  bind('POST', '/api/memories', 'Record a user-confirmed memory', { body: knowledge.memoryCreate, result: z.object({ memory }), creates: true },
    (req, reply) => reply.code(201).send({ memory: knowledge.createMemory(knowledge.memoryCreate.parse(req.body)) }));
  bind('GET', '/api/memories/:id', 'Get a memory', { result: z.object({ memory }) },
    (req) => ({ memory: knowledge.getMemory(id(req)) }));
  bind('PATCH', '/api/memories/:id', 'Edit or enable a memory', { body: knowledge.memoryEdit, result: z.object({ memory }) },
    (req) => ({ memory: knowledge.editMemory(id(req), knowledge.memoryEdit.parse(req.body)) }));
  bind('DELETE', '/api/memories/:id', 'Delete a memory', { body: knowledge.deleteRevision, result: ok },
    (req) => {
      knowledge.deleteMemory(id(req), knowledge.deleteRevision.parse(req.body).revision);
      return { ok: true };
    });

  // ---- 记忆状态机（TASK-006） ----
  const memoryRevisionOnly = z.strictObject({ revision });
  bind('POST', '/api/ai/memory-candidates', 'Extract a candidate memory (needs user confirmation)', {
    body: knowledge.memoryCandidateCreate,
    result: z.object({
      memory: memory.nullable(),
      duplicateOf: resourceId.nullable(),
      conflicts: z.array(z.object({ id: resourceId, content: z.string(), status: z.string() })),
    }),
    creates: true,
  }, (req, reply) => {
    const result = knowledge.createMemoryCandidate(knowledge.memoryCandidateCreate.parse(req.body));
    return reply.code(result.duplicateOf ? 200 : 201).send(result);
  });
  bind('POST', '/api/memories/:id/confirm', 'Confirm a candidate memory', {
    body: z.strictObject({ revision, supersedes: z.array(resourceId).max(10).optional() }),
    result: z.object({ memory }),
  }, (req) => ({
    memory: knowledge.confirmMemory(id(req), z.strictObject({
      revision, supersedes: z.array(resourceId).max(10).optional(),
    }).parse(req.body)),
  }));
  bind('POST', '/api/memories/:id/reject', 'Reject a candidate memory', {
    body: memoryRevisionOnly, result: ok,
  }, (req) => {
    knowledge.rejectMemoryCandidate(id(req), memoryRevisionOnly.parse(req.body).revision);
    return { ok: true };
  });
  for (const [action, status] of [['disable', 'disabled'], ['enable', 'active']] as const) {
    bind('POST', `/api/memories/:id/${action}`, `Set memory status to ${status}`, {
      body: memoryRevisionOnly, result: z.object({ memory }),
    }, (req) => ({
      memory: knowledge.setMemoryStatus(id(req), memoryRevisionOnly.parse(req.body).revision, status),
    }));
  }

  // ---- 外部资料（TASK-008A） ------------------------------------------------
  const resourceBody = z.object({
    id: resourceId,
    title: z.string(),
    description: z.string().nullable(),
    resourceType: z.enum(['text', 'pdf', 'url', 'github', 'doc', 'paper']),
    sourceUrl: z.string().nullable(),
    contentType: z.string().nullable(),
    contentHash: z.string().nullable(),
    extractionStatus: z.enum(['pending', 'processing', 'completed', 'failed']),
    extractionError: z.string().nullable(),
    sourceMetadata: z.unknown().nullable(),
    charCount: z.number(),
    revision,
    ...dates,
    chunks: z.array(z.object({
      ordinal: z.number(), page: z.number().nullable(),
      startOffset: z.number(), text: z.string(),
    })).optional(),
  });
  const resourceResult = z.object({ resource: resourceBody, duplicate: z.boolean() });
  const resourceErrors = { 404: 'resource_not_found' as const };

  bind('GET', '/api/resources', 'List saved external resources', {
    query: resources.resourceList, result: paged(resourceBody),
  }, (req) => resources.listResources(resources.resourceList.parse(req.query)));

  bind('GET', '/api/resources/search', 'Search inside resource text with page locations', {
    query: resources.resourceSearch,
    result: z.object({
      matches: z.array(z.object({
        resourceId: resourceId, ref: z.string(), title: z.string(), resourceType: z.string(),
        extractionStatus: z.string(), revision, ordinal: z.number(),
        page: z.number().nullable(), startOffset: z.number(), excerpt: z.string(),
      })),
    }),
  }, (req) => ({ matches: resources.searchResources(resources.resourceSearch.parse(req.query)) }));

  bind('POST', '/api/resources', 'Save a text resource', {
    body: resources.resourceCreateText, result: resourceResult, creates: true,
  }, (req, reply) => {
    const result = resources.createTextResource(resources.resourceCreateText.parse(req.body));
    return reply.code(result.duplicate ? 200 : 201).send(result);
  });

  bind('POST', '/api/resources/upload', 'Upload a PDF resource and extract its text', {
    body: resources.resourceUpload, result: resourceResult, creates: true, errors: resourceErrors,
  }, (req, reply) => {
    const result = resources.uploadResource(resources.resourceUpload.parse(req.body));
    return reply.code(result.duplicate ? 200 : 201).send(result);
  });

  bind('POST', '/api/resources/import-url', 'Save a web link and fetch its body when allowed', {
    body: resources.resourceImportUrl, result: resourceResult, creates: true,
    errors: { 502: 'fetch_failed' as const, 415: 'unsupported_content_type' as const, 413: 'resource_too_large' as const },
  }, async (req, reply) => {
    const result = await resources.importUrlResource(resources.resourceImportUrl.parse(req.body));
    return reply.code(result.duplicate ? 200 : 201).send(result);
  });

  bind('GET', '/api/resources/:id', 'Get a resource with its parsed segments', {
    result: z.object({ resource: resourceBody }), errors: resourceErrors,
  }, (req) => ({ resource: resources.getResource(id(req)) }));

  bind('PATCH', '/api/resources/:id', 'Edit resource title or notes', {
    body: resources.resourceEdit, result: z.object({ resource: resourceBody }), errors: resourceErrors,
  }, (req) => ({ resource: resources.editResource(id(req), resources.resourceEdit.parse(req.body)) }));

  bind('DELETE', '/api/resources/:id', 'Delete a resource, its segments and relations', {
    body: resources.resourceDelete, result: ok, errors: resourceErrors,
  }, (req) => {
    resources.deleteResource(id(req), resources.resourceDelete.parse(req.body).revision);
    return { ok: true };
  });

  bind('POST', '/api/resources/:id/retry-extraction', 'Retry PDF text extraction', {
    body: z.strictObject({ revision }), result: z.object({ resource: resourceBody }), errors: resourceErrors,
  }, (req) => ({ resource: resources.retryExtraction(id(req)) }));

  // AI 资料分析：只依据原文作答；不写记忆、不建计划、不生成经验。
  bind('POST', '/api/resources/:id/analyze', 'Analyze a resource with AI using its original text', {
    body: ai.resourceAnalyzeInput,
    result: z.object({
      answer: z.string(), citations: z.array(reference),
      status: z.enum(['answered', 'no_evidence']),
    }),
    errors: resourceErrors,
  }, (req, reply) => {
    resources.getResource(id(req));
    return ai.analyzeResource(
      req.session.accountId!, id(req), ai.resourceAnalyzeInput.parse(req.body), responseSignal(reply),
    );
  });

  bind('GET', '/api/knowledge-relations', 'Query real and proposed relations', {
    query: knowledge.relationList, result: paged(relation).extend({ focus: reference.nullable(), nodes: z.array(reference) }),
  }, (req) => knowledge.listRelations(knowledge.relationList.parse(req.query)));
  bind('GET', '/api/knowledge-relations/:id', 'Get relation provenance', { params: relationId, result: z.object({ relation }) },
    (req) => ({ relation: knowledge.getRelation(relationId.parse(req.params).id) }));
  bind('POST', '/api/knowledge-relations', 'Confirm a manual relation', {
    body: knowledge.relationCreate, result: z.object({ relation }), creates: true,
  }, (req, reply) => reply.code(201).send({ relation: knowledge.createRelation(knowledge.relationCreate.parse(req.body), 'user') }));
  bind('PATCH', '/api/knowledge-relations/:id', 'Edit, accept or reject a relation', {
    params: relationId, body: knowledge.relationEdit, result: z.object({ relation }),
  }, (req) => ({ relation: knowledge.editRelation(relationId.parse(req.params).id, knowledge.relationEdit.parse(req.body)) }));
  bind('DELETE', '/api/knowledge-relations/:id', 'Delete a semantic relation', {
    params: relationId, body: knowledge.deleteRevision, result: ok,
  }, (req) => {
    knowledge.deleteRelation(relationId.parse(req.params).id, knowledge.deleteRevision.parse(req.body).revision);
    return { ok: true };
  });
  bind('POST', '/api/ai/knowledge-relations', 'Suggest a semantic relation', {
    body: ai.relationSuggestion, result: z.object({ relation: relation.nullable() }), errors: providerErrors,
  }, async (req, reply) => ({ relation: await ai.suggestRelation(req.session.accountId!, ai.relationSuggestion.parse(req.body), responseSignal(reply)) }));

  bind('POST', '/api/ai/intent', 'Suggest an intent without calling a model', {
    body: ai.intentInput,
    result: z.object({
      // 兼容既有调用方的 6 种 mode
      mode: z.enum(['capture', 'discuss', 'explore', 'plan', 'recall', 'review']),
      requiresChoice: z.boolean(),
      // TASK-009A 增量字段
      intent: z.string(),
      confidence: z.string(),
      signals: z.array(z.string()),
      others: z.array(z.object({ intent: z.string(), score: z.number(), signals: z.array(z.string()) })),
      needsConfirmation: z.boolean(),
      question: z.string().nullable(),
      candidates: z.array(z.object({ kind: z.string(), id: z.string(), title: z.string() })),
    }),
  }, (req) => {
    const body = ai.intentInput.parse(req.body);
    const resolved = intentRouter.resolveIntent({
      input: body.input, mode: body.mode, intent: body.intent,
      page: body.page, topicId: body.topicId ?? null,
    });
    return {
      mode: intentRouter.toLegacyMode(resolved.intent) as 'capture' | 'discuss' | 'explore' | 'plan' | 'recall' | 'review',
      requiresChoice: resolved.confidence !== 'explicit',
      intent: resolved.intent,
      confidence: resolved.confidence,
      signals: resolved.signals,
      others: resolved.others,
      needsConfirmation: resolved.needsConfirmation,
      question: resolved.question,
      candidates: resolved.candidates,
    };
  });

  // ---- 全局长期记忆授权（TASK-009C-01B §08）----
  // 服务端权威值。浏览器本地偏好不得被当作授权；全局关闭后单次请求不能放开。
  bind('GET', '/api/settings/memory', 'Read the server-side long-term memory authorization', {
    result: z.object({ longTermMemoryEnabled: z.boolean(), source: z.literal('server') }),
  }, () => workspaceSettings.workspaceSettingsView());

  bind('PUT', '/api/settings/memory', 'Set the server-side long-term memory authorization', {
    body: z.strictObject({ longTermMemoryEnabled: z.boolean() }),
    result: z.object({ longTermMemoryEnabled: z.boolean(), source: z.literal('server') }),
  }, (req) => {
    const body = z.strictObject({ longTermMemoryEnabled: z.boolean() }).parse(req.body);
    workspaceSettings.setLongTermMemoryEnabled(body.longTermMemoryEnabled);
    return workspaceSettings.workspaceSettingsView();
  });

  // ---- 联网搜索与外网策略设置（WEB-ACCESS-001）----
  const networkSettingsSchema = z.object({
    webAccessEnabled: z.boolean(),
    effectiveAllowed: z.boolean(),
    offlineOnly: z.boolean(),
    runtimeMode: z.enum(['web', 'desktop']),
    maxLevel: z.number().int(),
    customSearchUrl: z.string().nullable(),
    hasCustomSearchKey: z.boolean(),
    defaultEngine: z.enum(['custom', 'builtin_public']),
    reason: z.string(),
  });
  const networkPatchBody = z.strictObject({
    webAccessEnabled: z.boolean().optional(),
    customSearchUrl: z.string().trim().max(500).nullable().optional(),
    customSearchKey: z.string().trim().max(500).nullable().optional(),
    clearCustomSearchKey: z.boolean().optional(),
  });

  bind('GET', '/api/settings/network', 'Read L3 web access policy and search provider settings', {
    result: networkSettingsSchema,
  }, () => workspaceSettings.networkSettingsView());

  bind('PATCH', '/api/settings/network', 'Update L3 web access toggle or custom web search endpoint', {
    body: networkPatchBody,
    result: networkSettingsSchema,
  }, (req) => {
    const body = networkPatchBody.parse(req.body ?? {});
    if (body.webAccessEnabled !== undefined) {
      workspaceSettings.setWebAccessEnabled(body.webAccessEnabled);
    }
    if (
      body.customSearchUrl !== undefined
      || body.customSearchKey !== undefined
      || body.clearCustomSearchKey === true
    ) {
      try {
        workspaceSettings.setWebSearchCustomConfig({
          url: body.customSearchUrl,
          apiKey: body.customSearchKey,
          clearApiKey: body.clearCustomSearchKey,
        });
      } catch (err) {
        throw new WorkspaceError(400, err instanceof Error ? err.message : 'invalid_search_url');
      }
    }
    return workspaceSettings.networkSettingsView();
  });

  bind('POST', '/api/settings/network/test', 'Run a live public web search probe to verify connectivity', {
    body: z.strictObject({
      query: z.string().trim().min(1).max(160).optional(),
      limit: z.number().int().min(1).max(6).optional(),
    }).optional(),
    result: z.object({
      ok: z.boolean(),
      engine: z.string().optional(),
      elapsedMs: z.number().optional(),
      items: z.array(z.object({
        title: z.string(),
        url: z.string(),
        snippet: z.string(),
        engine: z.string(),
      })).optional(),
      note: z.string().optional(),
      error: z.string().optional(),
    }),
  }, async (req, reply) => {
    const body = req.body && typeof req.body === 'object' && Object.keys(req.body as Record<string, unknown>).length > 0
      ? z.strictObject({
        query: z.string().trim().min(1).max(160).optional(),
        limit: z.number().int().min(1).max(6).optional(),
      }).parse(req.body)
      : {};
    try {
      const result = await webAccess.searchWebNow(body.query ?? 'Model Context Protocol', {
        limit: body.limit ?? 3,
        signal: responseSignal(reply),
      });
      return {
        ok: true,
        engine: result.engine,
        elapsedMs: result.elapsedMs,
        items: result.items.map((item) => ({
          title: item.title,
          url: item.url,
          snippet: item.snippet,
          engine: item.engine,
        })),
        note: result.note,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  // ---- 持久化连续对话（DESKTOP-003A §03）------------------------------------
  // 会话与消息都存在租户库里：一个 Vault = 一个租户库，天然隔离，不存在跨 Vault 混用。
  const conversationBody = z.object({
    id: resourceId,
    title: z.string(),
    titleSource: z.enum(['auto', 'user']),
    status: z.enum(['active', 'archived']),
    topicId: resourceId.nullable(),
    partnerMode: z.enum(['auto', 'tutor', 'practice', 'thinking', 'free']),
    modelId: z.string().nullable(),
    messageCount: z.number(),
    lastMessageAt: timeMs.nullable(),
    archivedAt: timeMs.nullable(),
    revision,
    createdAt: timeMs,
    updatedAt: timeMs,
  });
  const conversationMessageBody = z.object({
    id: resourceId,
    conversationId: resourceId,
    seq: z.number(),
    role: z.enum(['user', 'assistant']),
    content: z.string(),
    status: z.enum(['pending', 'streaming', 'complete', 'interrupted', 'failed']),
    intent: z.string().nullable(),
    partnerMode: z.string().nullable(),
    policy: z.unknown(),
    disclosure: z.unknown(),
    sentRefs: z.array(z.string()),
    citedRefs: z.array(z.string()),
    memoryDerived: z.boolean(),
    allowMemory: z.boolean(),
    sentItems: z.number(),
    modelId: z.string().nullable(),
    promptVersion: z.string().nullable(),
    requestId: z.string().nullable(),
    degraded: z.string().nullable(),
    errorCode: z.string().nullable(),
    createdAt: timeMs,
    updatedAt: timeMs,
  });
  const conversationSummaryBody = z.object({
    coveredFromSeq: z.number(),
    coveredToSeq: z.number(),
    sourceMessageIds: z.array(z.string()),
    sourceCount: z.number(),
    memoryDerived: z.boolean(),
    updatedAt: timeMs,
    text: z.string(),
  });
  const conversationStatusBody = z.object({
    conversationId: resourceId,
    generating: z.boolean(),
    activeMessageId: resourceId.nullable(),
    userMessageId: resourceId.nullable(),
    status: z.enum(['pending', 'streaming', 'complete', 'interrupted', 'failed', 'idle']),
    content: z.string(),
    startedAt: timeMs.nullable(),
    errorCode: z.string().nullable(),
    degraded: z.string().nullable(),
    lastMessage: conversationMessageBody.nullable(),
    summary: conversationSummaryBody.nullable(),
  });
  const conversationMessagePageBody = z.object({
    items: z.array(conversationMessageBody), limit: z.number(), offset: z.number(),
    nextOffset: z.number().nullable(), nextBeforeSeq: z.number().nullable(),
  });
  const conversationErrors = { 404: 'conversation_not_found' as const };

  bind('GET', '/api/conversations', 'List and search conversations in this vault', {
    query: conversations.conversationList, result: paged(conversationBody),
  }, (req) => conversations.listConversations(conversations.conversationList.parse(req.query)));

  bind('POST', '/api/conversations', 'Create a conversation (supports operationId idempotency)', {
    body: conversations.conversationCreate, result: z.object({ conversation: conversationBody }), creates: true,
  }, (req, reply) => reply.code(201).send({ conversation: conversations.createConversation(conversations.conversationCreate.parse(req.body)) }));

  bind('GET', '/api/conversations/active', 'Get the persisted active conversation for this vault', {
    query: conversations.messageList,
    result: z.object({
      conversation: conversationBody.nullable(),
      messages: conversationMessagePageBody.nullable(),
      status: conversationStatusBody.nullable(),
      summary: conversationSummaryBody.nullable(),
    }),
  }, (req) => {
    const active = conversations.getActiveConversation();
    if (!active) return { conversation: null, messages: null, status: null, summary: null };
    const query = conversations.messageList.parse(req.query);
    const allowMemory = workspaceSettings.longTermMemoryEnabled();
    const status = conversations.getConversationStatus(active.id, { allowMemory });
    return {
      conversation: active,
      messages: conversations.listMessages(active.id, query),
      status,
      summary: status.summary,
    };
  });

  bind('PUT', '/api/conversations/active', 'Set or clear the persisted active conversation for this vault', {
    body: conversations.activeConversationSet,
    result: z.object({ conversation: conversationBody.nullable() }),
    errors: conversationErrors,
  }, (req) => ({
    conversation: conversations.setActiveConversationId(conversations.activeConversationSet.parse(req.body).conversationId),
  }));

  bind('GET', '/api/conversations/:id', 'Get one conversation, its messages and current generation status', {
    query: conversations.messageList, result: z.object({
      conversation: conversationBody,
      messages: conversationMessagePageBody,
      status: conversationStatusBody,
      summary: conversationSummaryBody.nullable(),
    }), errors: conversationErrors,
  }, (req) => {
    const conversationId = id(req);
    const query = conversations.messageList.parse(req.query);
    const allowMemory = workspaceSettings.longTermMemoryEnabled();
    const status = conversations.getConversationStatus(conversationId, { allowMemory });
    return {
      conversation: conversations.getConversation(conversationId),
      messages: conversations.listMessages(conversationId, query),
      status,
      summary: status.summary,
    };
  });

  bind('GET', '/api/conversations/:id/status', 'Query current generation status and partial persisted content', {
    result: conversationStatusBody,
    errors: conversationErrors,
  }, (req) => conversations.getConversationStatus(id(req), { allowMemory: workspaceSettings.longTermMemoryEnabled() }));

  bind('PATCH', '/api/conversations/:id', 'Rename, link a topic, switch partner mode or archive', {
    body: conversations.conversationEdit, result: z.object({ conversation: conversationBody }), errors: conversationErrors,
  }, (req) => ({
    conversation: conversations.editConversation(id(req), conversations.conversationEdit.parse(req.body)),
  }));

  bind('DELETE', '/api/conversations/:id', 'Delete a conversation, cancel inflight turn and remove messages', {
    body: knowledge.deleteRevision, result: ok, errors: conversationErrors,
  }, (req) => {
    conversations.deleteConversation(id(req), knowledge.deleteRevision.parse(req.body).revision);
    return { ok: true };
  });

  bind('GET', '/api/conversations/:id/messages', 'List messages of a conversation', {
    query: conversations.messageList,
    result: conversationMessagePageBody,
    errors: conversationErrors,
  }, (req) => conversations.listMessages(id(req), conversations.messageList.parse(req.query)));

  bind('POST', '/api/conversations/:id/messages', 'Send one message and persist the whole turn', {
    body: companion.chatInput,
    result: z.object({
      conversation: conversationBody,
      userMessage: conversationMessageBody,
      assistantMessage: conversationMessageBody,
      response: z.unknown(),
      modelId: z.string().nullable(),
      replayed: z.boolean().optional(),
    }),
    errors: { ...providerErrors, ...conversationErrors, 409: 'conversation_turn_in_progress' as const },
  }, async (req, reply) => conversationTurn.sendTurn(
    req.session.accountId!,
    id(req),
    companion.chatInput.parse(req.body),
    responseSignal(reply),
  ));

  // 流式：一条 SSE 通道，事件 status / delta / done / error。
  // CONVERSATION-001：客户端切换页面导致 SSE 断开时仅卸载监听，绝不中止服务端后台生成与落库；
  // 只有显式 POST /cancel、删除会话或服务停机才中断生成。
  bind('POST', '/api/conversations/:id/messages/stream', 'Stream one turn (SSE: status/delta/done/error)', {
    body: companion.chatInput,
    result: z.object({ streamed: z.literal(true) }),
    errors: conversationErrors,
  }, async (req, reply) => {
    const conversationId = id(req);
    const input = companion.chatInput.parse(req.body);
    // 先校验会话存在，避免向已删除会话返回 200 SSE
    conversations.getConversation(conversationId);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const disconnectController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) disconnectController.abort();
    });
    try {
      const result = await conversationTurn.sendTurn(
        req.session.accountId!, conversationId, input, disconnectController.signal, {
          onStatus: (status, message) => send('status', {
            status, messageId: message.id, conversationId, seq: message.seq,
          }),
          onDelta: (visible) => send('delta', { text: visible }),
        },
      );
      send('done', {
        conversationId,
        conversation: result.conversation,
        userMessageId: result.userMessage.id,
        assistantMessageId: result.assistantMessage.id,
        userMessage: result.userMessage,
        assistantMessage: result.assistantMessage,
        status: result.assistantMessage.status,
        answer: result.assistantMessage.content,
        disclosure: result.assistantMessage.disclosure,
        degraded: result.assistantMessage.degraded,
        errorCode: result.assistantMessage.errorCode,
        modelId: result.modelId,
        outboundStatus: result.response.outboundStatus ?? null,
        response: result.response,
        replayed: result.replayed === true,
      });
    } catch (error) {
      send('error', {
        conversationId,
        error: error instanceof WorkspaceError ? error.error : 'turn_failed',
        status: error instanceof WorkspaceError ? error.status : 500,
        // 模型不可用必须如实说，不能伪造回答。
        message: error instanceof WorkspaceError
          ? '本轮没有生成回答（详见 error 码）。'
          : '本轮生成失败；已发送的字节不会因为失败而撤回。',
      });
    } finally {
      if (!res.writableEnded) res.end();
    }
    return { streamed: true as const };
  });

  bind('POST', '/api/conversations/:id/retry', 'Retry a failed or interrupted assistant message without duplicating user input', {
    body: conversationTurn.retryTurnInput,
    result: z.object({
      conversation: conversationBody,
      userMessage: conversationMessageBody,
      assistantMessage: conversationMessageBody,
      response: z.unknown(),
      modelId: z.string().nullable(),
    }),
    errors: { ...providerErrors, ...conversationErrors, 409: 'conversation_turn_in_progress' as const },
  }, async (req, reply) => conversationTurn.retryTurn(
    req.session.accountId!,
    id(req),
    conversationTurn.retryTurnInput.parse(req.body ?? {}),
    responseSignal(reply),
  ));

  bind('POST', '/api/conversations/:id/retry/stream', 'Stream retry of a failed or interrupted assistant message', {
    body: conversationTurn.retryTurnInput,
    result: z.object({ streamed: z.literal(true) }),
    errors: conversationErrors,
  }, async (req, reply) => {
    const conversationId = id(req);
    const input = conversationTurn.retryTurnInput.parse(req.body ?? {});
    conversations.getConversation(conversationId);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const disconnectController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) disconnectController.abort();
    });
    try {
      const result = await conversationTurn.retryTurn(
        req.session.accountId!, conversationId, input, disconnectController.signal, {
          onStatus: (status, message) => send('status', {
            status, messageId: message.id, conversationId, seq: message.seq,
          }),
          onDelta: (visible) => send('delta', { text: visible }),
        },
      );
      send('done', {
        conversationId,
        conversation: result.conversation,
        userMessageId: result.userMessage.id,
        assistantMessageId: result.assistantMessage.id,
        userMessage: result.userMessage,
        assistantMessage: result.assistantMessage,
        status: result.assistantMessage.status,
        answer: result.assistantMessage.content,
        disclosure: result.assistantMessage.disclosure,
        degraded: result.assistantMessage.degraded,
        errorCode: result.assistantMessage.errorCode,
        modelId: result.modelId,
        outboundStatus: result.response.outboundStatus ?? null,
        response: result.response,
      });
    } catch (error) {
      send('error', {
        conversationId,
        error: error instanceof WorkspaceError ? error.error : 'turn_failed',
        status: error instanceof WorkspaceError ? error.status : 500,
        message: error instanceof WorkspaceError
          ? '重试未能生成回答（详见 error 码）。'
          : '重试生成失败；已发送的字节不会因为失败而撤回。',
      });
    } finally {
      if (!res.writableEnded) res.end();
    }
    return { streamed: true as const };
  });

  bind('POST', '/api/conversations/:id/cancel', 'Interrupt the running turn of a conversation', {
    result: z.object({ cancelled: z.boolean(), messageId: resourceId.nullable() }),
    query: conversations.cancelQuery, errors: conversationErrors,
  }, (req) => {
    conversations.getConversation(id(req));
    return conversationTurn.cancelConversationTurn(id(req), conversations.cancelQuery.parse(req.query).operationId);
  });

  bind('POST', '/api/conversations/:id/context', 'Preview the context and budget this conversation would send', {
    body: z.strictObject({
      query: z.string().trim().min(1).max(4000),
      useMemory: z.boolean().optional(),
      budgetChars: z.number().int().min(1000).max(18000).optional(),
    }),
    result: z.unknown(),
    errors: conversationErrors,
  }, (req) => {
    const conversationId = id(req);
    const conversation = conversations.getConversation(conversationId);
    const body = z.strictObject({
      query: z.string().trim().min(1).max(4000),
      useMemory: z.boolean().optional(),
      budgetChars: z.number().int().min(1000).max(18000).optional(),
    }).parse(req.body);
    // 只预览，不调用模型、不产生任何 AI 消耗。
    const bundle = buildContext({
      query: body.query,
      mode: 'discuss',
      topicId: conversation.topicId,
      conversationId,
      useMemory: body.useMemory,
      ...(body.budgetChars ? { budgetChars: body.budgetChars } : {}),
    });
    return {
      ...contextPayload(bundle),
      budget: bundle.budget,
      budgetPlan: bundle.budgetPlan,
      conversation: bundle.conversation,
      dropped: bundle.dropped,
      withheld: bundle.ledger.withheld,
      scene: bundle.policy.scene,
      sceneReason: bundle.policy.reason,
      terms: bundle.terms,
    };
  });


  bind('POST', '/api/ai/chat', 'Unified companion entry: intent → policy → context/tools', {
    body: companion.chatInput,
    result: z.object({
      status: z.enum(['answered', 'needs_confirmation', 'no_evidence']),
      intent: z.unknown(),
      policy: z.unknown(),
      /** DESKTOP-003C：本轮生效的伙伴模式（一个伙伴，四种行为策略）。 */
      partner: z.unknown().optional(),
      /** DESKTOP-003A：历史指代解析结果（继续/上次/昨天）。 */
      historyReference: z.unknown().optional(),
      answer: z.string().nullable(),
      question: z.string().nullable(),
      candidates: z.array(z.object({ kind: z.string(), id: z.string(), title: z.string() })),
      citations: z.array(reference),
      // §4.5 来源透明化三态：候选(含扣留原因) / 实际发送 / 模型实际引用
      disclosure: z.unknown().nullable(),
      // TASK-009C-01D：轮次级真实出站账本与撤权信息（不得被 schema 截断）
      outboundStatus: z.unknown().optional(),
      outboundRounds: z.unknown().optional(),
      sentPackets: z.number().optional(),
      sentRefs: z.unknown().optional(),
      agentMemoryRevoked: z.boolean().optional(),
      agentTermination: z.unknown().optional(),
      agentWithheld: z.unknown().optional(),
      steps: z.array(z.object({
        toolId: z.string(), permissionStatus: z.string(), executionStatus: z.string(),
      })).optional(),
      degraded: z.string(),
      observability: z.unknown(),
    }),
    errors: providerErrors,
  }, (req, reply) => companion.respond(
    req.session.accountId!, companion.chatInput.parse(req.body), responseSignal(reply),
  ));

  // DAILY-PLANNER-001：今日实况快照 + 需求拆解与时段优先级规划闭环
  bind('GET', '/api/today/overview', 'Get today schedules, bucketed priority todos and recent diaries', {
    query: z.strictObject({
      timezone: z.string().trim().max(100).optional(),
    }),
    result: z.unknown(),
  }, (req) => {
    const query = z.strictObject({ timezone: z.string().trim().max(100).optional() }).parse(req.query);
    return dailyPlanner.getTodayOverview({ timezone: query.timezone });
  });

  // BRIEFING-001：每日早报（确定性本地秒出）& 晚间自动汇总日记草稿（只生成草稿，用户确认才入库）
  bind('GET', '/api/briefing/morning', 'Get deterministic daily morning briefing (schedules, priorities, recent captures)', {
    query: z.strictObject({
      timezone: z.string().trim().max(100).optional(),
    }),
    result: z.unknown(),
  }, (req) => {
    const query = z.strictObject({ timezone: z.string().trim().max(100).optional() }).parse(req.query);
    return dailyBrief.buildMorningBrief({ timezone: query.timezone });
  });

  bind('POST', '/api/briefing/evening-draft', 'Generate an editable evening growth diary summary draft without overwriting confirmed diary', {
    body: z.strictObject({
      dateKey: diaries.dateKeySchema.optional(),
      timezone: z.string().trim().max(100).optional(),
      useAi: z.boolean().optional(),
      useMemory: z.boolean().optional(),
    }),
    result: z.unknown(),
  }, async (req, reply) => {
    const body = z.strictObject({
      dateKey: diaries.dateKeySchema.optional(),
      timezone: z.string().trim().max(100).optional(),
      useAi: z.boolean().optional(),
      useMemory: z.boolean().optional(),
    }).parse(req.body ?? {});
    return dailyBrief.buildEveningDiaryDraft({
      accountId: req.session.accountId!,
      dateKey: body.dateKey,
      timezone: body.timezone,
      useAi: body.useAi,
      useMemory: body.useMemory,
      signal: responseSignal(reply),
    });
  });

  bind('POST', '/api/ai/daily-plan/propose', 'Analyze conversation/requirements into a time-bucket priority plan proposal', {
    body: dailyPlanner.proposeDailyPlanInput,
    result: z.unknown(),
    errors: providerErrors,
  }, (req, reply) => dailyPlanner.proposeDailyPlan(
    dailyPlanner.proposeDailyPlanInput.parse(req.body),
    responseSignal(reply),
  ));

  bind('POST', '/api/daily-plan/commit', 'User-confirmed transactional commit of daily requirements and priority time-bucket items', {
    body: dailyPlanner.commitDailyPlanInput,
    result: z.unknown(),
    creates: true,
    errors: { 409: 'operation_key_conflict' as const },
  }, (req) => dailyPlanner.commitDailyPlan(
    dailyPlanner.commitDailyPlanInput.parse(req.body),
  ));
  bind('GET', '/api/ai/recall', 'Find local evidence before choosing what to send', {
    query: ai.recallSearch,
    result: z.object({
      records: z.array(reference),
      /** 记忆检索的真实状态：关闭全局记忆时为 disabled_by_global_switch（按授权没搜，不是没搜到）。 */
      memorySearch: z.enum(['enabled', 'disabled_by_global_switch']).optional(),
    }),
  }, (req) => ai.searchRecall(ai.recallSearch.parse(req.query)));
  bind('POST', '/api/ai/respond', 'Respond with selected evidence', {
    body: ai.conversationInput,
    result: z.object({
      answer: z.string(), citations: z.array(reference),
      status: z.enum(['answered', 'no_evidence']),
      // 来源三态与出站账本（候选 / 实际发送 / 模型实际引用）
      sources: z.unknown().optional(),
      outbound: z.unknown().optional(),
      // P0-01A：因来源不可验证而未回传的历史条目数
      historyWithheld: z.number().optional(),
      // P0-01A：下一轮可回传的历史来源令牌
      historyProvenance: z.unknown().optional(),
    }),
    errors: providerErrors,
  }, (req, reply) => ai.answerWithContext(req.session.accountId!, ai.conversationInput.parse(req.body), responseSignal(reply)));

  // 预览 ContextEngine 会挑什么：不调用模型，便于前端展示与排查。
  // 需要会话，返回的永远是当前账号自己的数据；debug=true 才额外返回排除项与统计。
  const contextInput = z.strictObject({
    query: z.string().trim().min(1).max(4000),
    mode: z.enum(['capture', 'discuss', 'explore', 'plan', 'recall', 'review']).optional(),
    scene: z.enum([
      'general', 'discussion', 'planning', 'scheduling', 'recall',
      'topic_continue', 'review', 'knowledge_explore',
    ]).optional(),
    topicId: resourceId.optional(),
    planId: resourceId.optional(),
    refs: z.array(ai.contextRef).max(8).optional(),
    useMemory: z.boolean().optional(),
    budgetChars: z.number().int().min(1000).max(18000).optional(),
    /** 会话 id：给了就由服务端取该会话的短期上下文并计入预算（§03 短期 vs 长期）。 */
    conversationId: resourceId.optional(),
    debug: z.boolean().optional(),
  });
  bind('POST', '/api/ai/context', 'Preview the personal context that would be sent', {
    body: contextInput,
    result: z.object({
      topicState: z.unknown().nullable(),
      sources: z.array(reference),
      notes: z.array(z.string()),
      budget: z.object({ limitChars: z.number(), usedChars: z.number(), itemLimit: z.number() }),
      dropped: z.array(z.object({
        ref: z.string(), section: z.string(), score: z.number(), reason: z.string(),
      })),
      scene: z.string(),
      sceneReason: z.string(),
      terms: z.array(z.string()),
      policy: z.unknown(),
      debug: z.unknown().optional(),
    }),
  }, (req) => {
    const body = contextInput.parse(req.body);
    const bundle = buildContext({
      query: body.query, mode: body.mode ?? 'discuss', scene: body.scene,
      topicId: body.topicId ?? null, planId: body.planId ?? null,
      explicitRefs: body.refs, useMemory: body.useMemory, budgetChars: body.budgetChars,
      conversationId: body.conversationId ?? null,
    });
    return {
      ...contextPayload(bundle),
      budget: bundle.budget,
      dropped: bundle.dropped,
      scene: bundle.policy.scene,
      sceneReason: bundle.policy.reason,
      terms: bundle.terms,
      policy: bundle.policy,
      ...(body.debug === true
        ? { debug: { excluded: bundle.excluded, stats: bundle.stats } }
        : {}),
    };
  });
  bind('POST', '/api/captures/:id/organize-draft', 'Suggest an edited version of a capture', {
    result: z.object({ draft: ai.captureDraftOutput, source: reference }), errors: providerErrors,
  }, async (req, reply) => {
    const source = knowledge.getNode(`capture:${id(req)}`, 4000);
    const draft = await ai.summarizeRecord(req.session.accountId!, source, ai.captureDraftOutput,
      '根据来源整理念头。输出 title、organizedText 和 questions 数组；保留原意，不添加未提供的事实。', responseSignal(reply), 4000);
    return { draft, source };
  });
  bind('POST', '/api/attempts/:id/experience-draft', 'Draft a summary of recorded practice', {
    result: z.object({ draft: ai.experienceDraftOutput, source: reference, confirmation: z.object({
      originKind: z.literal('attempt'), originAttemptId: resourceId, contextCaptureId: resourceId.nullable(), expectedSourceRevision: revision,
      sourceKeys: z.array(knowledge.nodeRef), by: z.literal('model'), modelBasis: z.enum(['observation', 'inference']),
    }) }),
    errors: providerErrors,
  }, async (req, reply) => {
    const attemptId = id(req);
    let basis;
    try {
      basis = draftFromAttempt(attemptId);
    } catch (error) {
      if (error instanceof ExperienceHttpError) throw new WorkspaceError(error.status, String(error.body.error));
      throw error;
    }
    const source = knowledge.getNode(`attempt:${attemptId}`);
    const draft = await ai.summarizeRecord(req.session.accountId!, source, ai.experienceDraftOutput,
      '根据实际完成的实践和记录的结果总结经验。输出 title、understanding、conditions、limitations、modelBasis（observation 或 inference）。不得虚构成果。', responseSignal(reply));
    return { draft, source, confirmation: {
      originKind: basis.originKind, originAttemptId: attemptId, contextCaptureId: basis.contextCaptureId,
      sourceKeys: [source.ref], by: 'model', modelBasis: draft.modelBasis, expectedSourceRevision: source.revision,
    } };
  });
  bind('POST', '/api/captures/:id/topic', 'Create a topic containing the original capture', {
    body: topicFromCapture,
    result: z.looseObject({ topic: z.looseObject({ id: resourceId, title: z.string(), revision }), replayed }), creates: true,
  }, (req, reply) => {
    const captureId = id(req);
    const fields = topicFromCapture.parse(req.body);
    try {
      const result = sqlite.transaction(() => {
        knowledge.getNode(`capture:${captureId}`);
        return createTopic({ ...fields, captureIds: [captureId] });
      }).immediate();
      return reply.code(result.status).send(result.body);
    } catch (error) {
      if (error instanceof TopicHttpError) return reply.code(error.status).send(error.body);
      throw error;
    }
  });

  // ---------- 成长日记（GROWTH-DIARY-001）----------
  const diaryDateParams = z.strictObject({ dateKey: diaries.dateKeySchema });
  const diaryDate = (req: FastifyRequest) => diaryDateParams.parse(req.params).dateKey;
  const diaryRecordSchema = z.object({
    id: resourceId,
    scopeType: diaries.diaryScopeSchema,
    dateKey: diaries.dateKeySchema,
    timezone: z.string(),
    topicId: resourceId.nullable(),
    status: diaries.diaryStatusSchema,
    origin: diaries.diaryOriginSchema,
    bodyMarkdown: z.string(),
    userReflection: z.string(),
    sources: z.array(z.unknown()),
    aiDraft: z.unknown().nullable(),
    hasStaleSources: z.boolean(),
    revision: z.number().int().min(0),
    lockVersion: z.number().int().min(1),
    revisions: z.array(z.unknown()),
    confirmedAt: timeMs.nullable(),
    createdAt: timeMs,
    updatedAt: timeMs,
    syncedCaptureId: resourceId.nullable(),
  });
  const diarySyncedCaptureBody = z.strictObject({
    captureId: resourceId.nullable(),
  });

  bind('GET', '/api/diaries', 'List persisted growth diaries with live source reconciliation', {
    query: diaries.diaryListQuery,
    result: paged(diaryRecordSchema),
  }, (req) => diaries.listDiaries(diaries.diaryListQuery.parse(req.query)));

  bind('POST', '/api/diaries/import-local', 'Idempotently migrate legacy localStorage diaries into SQLite', {
    body: diaries.diaryImportLocalInput,
    result: z.object({
      imported: z.number().int().min(0),
      skipped: z.number().int().min(0),
      dateKeys: z.array(diaries.dateKeySchema),
    }),
  }, (req) => diaries.importLocalDiaries(diaries.diaryImportLocalInput.parse(req.body)));

  bind('GET', '/api/diaries/:dateKey', 'Get one daily growth diary by YYYY-MM-DD', {
    params: diaryDateParams,
    result: z.object({ diary: diaryRecordSchema.nullable() }),
  }, (req) => ({ diary: diaries.getDailyDiary(diaryDate(req)) }));

  bind('PUT', '/api/diaries/:dateKey/draft', 'Save an unconfirmed daily diary draft', {
    params: diaryDateParams,
    body: diaries.diaryDraftSaveInput,
    result: z.object({ diary: diaryRecordSchema }),
  }, (req) => ({
    diary: diaries.saveDailyDiaryDraft(diaryDate(req), diaries.diaryDraftSaveInput.parse(req.body)),
  }));

  bind('POST', '/api/diaries/:dateKey/confirm', 'Confirm a daily diary and append an immutable revision snapshot', {
    params: diaryDateParams,
    body: diaries.diaryConfirmInput,
    result: z.object({ diary: diaryRecordSchema }),
  }, (req) => ({
    diary: diaries.confirmDailyDiary(diaryDate(req), diaries.diaryConfirmInput.parse(req.body)),
  }));

  bind('POST', '/api/diaries/:dateKey/ai-draft', 'Generate an evidence-grounded AI daily diary draft (P0-01 granted)', {
    params: diaryDateParams,
    body: diaries.diaryAiDraftRequest,
    result: z.object({
      diary: diaryRecordSchema,
      disclosure: z.unknown(),
    }),
    errors: providerErrors,
  }, (req, reply) => diaries.generateDailyAiDraft(
    req.session.accountId!,
    diaryDate(req),
    diaries.diaryAiDraftRequest.parse(req.body ?? {}),
    responseSignal(reply),
  ));

  bind('POST', '/api/diaries/:dateKey/ai-draft/dismiss', 'Dismiss the current AI diary draft without affecting user text', {
    params: diaryDateParams,
    result: z.object({ diary: diaryRecordSchema }),
  }, (req) => ({ diary: diaries.dismissDailyAiDraft(diaryDate(req)) }));

  bind('POST', '/api/diaries/:dateKey/refresh-sources', 'Refresh source revisions and excerpts without overwriting user text', {
    params: diaryDateParams,
    result: z.object({ diary: diaryRecordSchema }),
  }, (req) => ({ diary: diaries.refreshDailyDiarySources(diaryDate(req)) }));

  bind('PATCH', '/api/diaries/:dateKey/synced-capture', 'Link a synced capture ID to a daily diary', {
    params: diaryDateParams,
    body: diarySyncedCaptureBody,
    result: z.object({ diary: diaryRecordSchema }),
  }, (req) => ({
    diary: diaries.linkDiarySyncedCapture(diaryDate(req), diarySyncedCaptureBody.parse(req.body).captureId),
  }));

  bind('DELETE', '/api/diaries/:dateKey', 'Delete a daily diary without deleting original business records', {
    params: diaryDateParams,
    body: diaries.diaryDeleteInput.optional(),
    result: z.object({ deleted: z.literal(true), dateKey: diaries.dateKeySchema }),
  }, (req) => diaries.deleteDailyDiary(
    diaryDate(req),
    req.body && typeof req.body === 'object' && Object.keys(req.body as Record<string, unknown>).length > 0
      ? diaries.diaryDeleteInput.parse(req.body)
      : undefined,
  ));

  // ---------- 新手体验样本（可一键加载、可一键精确清除，绝不碰用户真实记录） ----------
  const sampleSeedStatusSchema = z.object({
    version: z.literal('v1'),
    installed: z.boolean(),
    counts: z.object({
      topics: z.number().int().min(0),
      thoughts: z.number().int().min(0),
      experiences: z.number().int().min(0),
      attempts: z.number().int().min(0),
      diaries: z.number().int().min(0),
      memories: z.number().int().min(0),
      plans: z.number().int().min(0),
      schedules: z.number().int().min(0),
    }),
    totalRecords: z.number().int().min(0),
  });

  bind('GET', '/api/workspace/sample-seed', 'Inspect whether onboarding sample records are installed', {
    result: sampleSeedStatusSchema,
  }, () => sampleSeed.getSampleSeedStatus());

  bind('POST', '/api/workspace/sample-seed', 'Install idempotent onboarding sample records', {
    body: sampleSeed.sampleSeedInstallBody,
    result: z.object({
      alreadyInstalled: z.boolean(),
      insertedCount: z.number().int().min(0),
      status: sampleSeedStatusSchema,
    }),
  }, (req) => {
    const parsed = req.body && typeof req.body === 'object' && Object.keys(req.body as Record<string, unknown>).length > 0
      ? sampleSeed.sampleSeedInstallBody.parse(req.body)
      : undefined;
    return sampleSeed.installSampleSeed(parsed?.timezone);
  });

  bind('DELETE', '/api/workspace/sample-seed', 'Permanently delete only onboarding sample records without touching user data', {
    result: z.object({
      cleared: z.literal(true),
      deletedCount: z.number().int().min(0),
      status: sampleSeedStatusSchema,
    }),
  }, () => sampleSeed.clearSampleSeed());

  const sessionSuccess = z.object({ ok: z.literal(true), accountId: z.string(), username: z.string() });
  const json = (type: z.ZodType) => ({ 'application/json': { schema: jsonSchema(type) } });
  paths['/api/session/create'] = { post: {
    summary: 'Authenticate the workspace owner', security: [],
    requestBody: { required: true, content: json(z.object({
      username: z.string().min(1).max(120), password: z.string().min(12).max(256),
    })) },
    responses: {
      200: { description: 'Authenticated', content: json(sessionSuccess), headers: {
        'Set-Cookie': { schema: { type: 'string' }, description: 'Workspace session cookie' },
      } },
      ...Object.fromEntries(Object.entries({
        400: 'Invalid credential input', 401: 'Invalid credentials', 403: 'Host or origin rejected',
        429: 'Too many attempts', 503: 'Workspace owner setup required',
      }).map(([status, description]) => [status, { description, content: json(problem) }])),
    },
  } };
  paths['/api/session/check'] = { get: {
    summary: 'Check session', responses: { 200: { description: 'Authenticated', content: json(sessionSuccess) },
      401: { description: 'Session required', content: json(problem) } },
  } };
  paths['/api/session/destroy'] = { post: {
    summary: 'Revoke the current session', responses: { 200: { description: 'Revoked', content: json(ok) },
      401: { description: 'Session required', content: json(problem) } },
  } };
  paths['/api/ai/assist-capture/stream'] = { post: {
    summary: 'Stream an assist-capture reply using server-sent events',
    requestBody: { required: true, content: json(z.object({
      message: z.string().min(1).max(4000),
      history: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() })).optional(),
    })) },
    responses: {
      200: { description: 'SSE events in order: start, zero or more delta, then done or error',
        content: { 'text/event-stream': { schema: { type: 'string' } } },
        'x-sse-events': {
          start: { modelId: 'string', configName: 'string' }, delta: { text: 'string' },
          done: { reply: 'string', draft: 'object|null', modelId: 'string', configName: 'string', usage: 'object|null', durationMs: 'number' },
          error: { error: 'string', message: 'string' },
        },
      },
      400: { description: 'Invalid message', content: json(problem) },
      401: { description: 'Session required', content: json(problem) },
      409: { description: 'AI unavailable', content: json(problem) },
    },
  } };

  // 把手写 schema 登记进真实接口清单，未登记的端点由 apiCatalog 以 legacy 形式补齐。
  for (const [url, ops] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(ops)) {
      setOperation(url, method, operation as Record<string, unknown>);
    }
  }

  app.get('/api/openapi.json', () => {
    const stats = catalogStats();
    return {
      openapi: '3.1.0',
      info: {
        title: '拾念 SHINIAN Workspace API',
        version: '1.1.0',
        description:
          `共收录 ${stats.total} 个真实端点：${stats.typed} 个带完整 schema，`
          + `${stats.legacy} 个为既有实现（x-implementation: legacy-untyped，约定见 docs/）。`
          + '除 /api/session/create 外，所有 /api 端点都要求会话 Cookie。',
      },
      components: { securitySchemes: { workspaceSession: { type: 'apiKey', in: 'cookie', name: 'shinian_sid' } } },
      security: [{ workspaceSession: [] }],
      paths: buildOpenApiPaths(),
      'x-catalog': stats,
    };
  });
}
