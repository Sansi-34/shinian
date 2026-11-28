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
  })),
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
  state: z.enum(['todo', 'in_progress', 'done', 'cancelled']), revision, ...dates,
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

  // 统一 AI 伙伴入口：一个身份，按意图调度已有能力（§05/§10）。
  bind('POST', '/api/ai/chat', 'Unified companion entry: intent → policy → context/tools', {
    body: companion.chatInput,
    result: z.object({
      status: z.enum(['answered', 'needs_confirmation', 'no_evidence']),
      intent: z.unknown(),
      policy: z.unknown(),
      answer: z.string().nullable(),
      question: z.string().nullable(),
      candidates: z.array(z.object({ kind: z.string(), id: z.string(), title: z.string() })),
      citations: z.array(reference),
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
  bind('GET', '/api/ai/recall', 'Find local evidence before choosing what to send', {
    query: ai.recallSearch, result: z.object({ records: z.array(reference) }),
  }, (req) => ai.searchRecall(ai.recallSearch.parse(req.query)));
  bind('POST', '/api/ai/respond', 'Respond with selected evidence', {
    body: ai.conversationInput,
    result: z.object({ answer: z.string(), citations: z.array(reference), status: z.enum(['answered', 'no_evidence']) }),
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
