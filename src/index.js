#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  checkBatchEdit,
  coreMcpTools,
  formatValidationIssues,
  loadSkill,
  mcpTools,
  searchSkills,
  SKILL_NAME_HINT,
  newGuideState,
  resolveToolAlias,
  suggestToolNames,
  toolGuidance,
  briefGuidance,
  toolSchema,
  toolSkill,
  validateToolArgs,
} from '@vexo/editor-tools';
import { z } from 'zod';
import { CORE_INSTRUCTIONS } from '@vexo/editor-tools';
import { EditorBridge } from './bridge.js';
import { startHttpServer } from './http.js';

// "stdio" (default): the MCP client starts this process. "http": a long-running server that
// clients reach at http://<host>:<port>/mcp, e.g. the always-on Docker service.
const TRANSPORT = (process.env.MCP_TRANSPORT || 'stdio').toLowerCase();
const HTTP_PORT = Number(process.env.MCP_HTTP_PORT || 7342);
const HTTP_HOST = process.env.MCP_HTTP_HOST || '127.0.0.1';
// Host headers accepted over HTTP (DNS rebinding protection); localhost is always allowed
const HTTP_ALLOWED_HOSTS = (process.env.MCP_HTTP_ALLOWED_HOSTS || '')
  .split(',')
  .map((h) => h.trim())
  .filter(Boolean);

const PORT = Number(process.env.SVG_EDITOR_BRIDGE_PORT || 7341);
// 0.0.0.0 inside a container, so the published port reaches it; keep 127.0.0.1 elsewhere
const HOST = process.env.SVG_EDITOR_BRIDGE_HOST || '127.0.0.1';
const ALLOWED_ORIGINS = (process.env.SVG_EDITOR_ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

// stdout carries the MCP protocol, so logs go to stderr
const log = (msg) => process.stderr.write(`[svgtool-mcp] ${msg}\n`);

const bridge = new EditorBridge({ port: PORT, host: HOST, allowedOrigins: ALLOWED_ORIGINS, log });

const SERVER_INFO = { name: 'svgtool', version: '0.1.0' };
const SERVER_OPTIONS = {
  instructions: `${CORE_INSTRUCTIONS}
MCP: the editor must be open in a browser; call editor_status if disconnected. Do not request media descriptions unless the user asks for verification or a closer media match.`,
};

// Tools are recorded here and registered on each McpServer that createServer() makes: stdio
// uses one, while HTTP needs one per client session. All of them drive the same editor bridge.
const toolRegistrations = [];
const server = { registerTool: (...registration) => toolRegistrations.push(registration) };

function createServer() {
  const mcp = new McpServer(SERVER_INFO, SERVER_OPTIONS);
  const loadedSkills = new Set();
  // per client session: loaded skills, the guide's notes and review counter, and which index
  // search offered each skill (so a load is counted against its search)
  const state = { loadedSkills, guide: newGuideState(loadedSkills), offered: new Map() };
  for (const [name, config, handler] of toolRegistrations) {
    // a tool without an input schema is called with only the request context, not arguments
    mcp.registerTool(name, config, (...call) =>
      handler(config.inputSchema ? call[0] : {}, state),
    );
  }
  return mcp;
}

/**
 * Forwards a tool call to the editor tab and returns its JSON answer as text. Pictures a command
 * attaches as `__images` (e.g. search_media's numbered contact sheet) go back as image content.
 */
async function run(method, params = {}, toolId) {
  try {
    const result = await bridge.call(method, params, { toolId });
    const {
      __images: images,
      __file: file,
      ...rest
    } = result && typeof result === 'object' && !Array.isArray(result) ? result : { value: result };
    const body = result && typeof result === 'object' && !Array.isArray(result) ? rest : result;
    return {
      ...(method === 'batchEdit' && result?.ok === false ? { isError: true } : {}),
      content: [
        ...(Array.isArray(images)
          ? images.map(({ data, mimeType }) => ({ type: 'image', data, mimeType }))
          : []),
        ...(file
          ? [
              {
                type: 'resource',
                resource: {
                  uri: `vexo-media://${encodeURIComponent(file.id)}/${encodeURIComponent(file.name)}`,
                  mimeType: file.mimeType,
                  blob: file.data,
                },
              },
            ]
          : []),
        // a command that answers nothing still needs text: JSON.stringify(undefined) is undefined
        { type: 'text', text: JSON.stringify(body ?? null, null, 2) },
      ],
    };
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err.message }] };
  }
}

/**
 * Puts the guide's notes for this call (skills to load, design brief, review reminders) at the top
 * of a tool result, plus recommended skills on design brief results. `header` names the tool for
 * call_tool results.
 */
function withGuidance(result, name, args, state, header) {
  if (!result || result.isError) return result;
  const notes = toolGuidance(state.guide, name, args);
  if (name === 'get_design_brief' || name === 'set_design_brief') {
    const text = [...(result.content ?? [])].reverse().find((part) => part.type === 'text')?.text;
    try {
      const note = text ? briefGuidance(JSON.parse(text)) : null;
      if (note) notes.push(note);
    } catch {
      // not JSON: nothing to recommend from
    }
  }
  const lines = [...(header ? [header] : []), ...notes];
  if (!lines.length) return result;
  return {
    ...result,
    content: [{ type: 'text', text: lines.join('\n') }, ...(result.content ?? [])],
  };
}

function schemaHelp(name) {
  const schema = toolSchema(name, 'mcp');
  return `Tool schema: ${schema.name}\nDescription: ${schema.description}\nInput schema:\n${JSON.stringify(schema.inputSchema, null, 2)}`;
}

function invalidArgsResult(name, issues) {
  return {
    isError: true,
    content: [
      { type: 'text', text: `Invalid ${name} arguments: ${formatValidationIssues(issues)}` },
      { type: 'text', text: schemaHelp(name) },
    ],
  };
}

function unknownToolResult(name) {
  const coreNames = new Set(coreMcpTools.map((tool) => tool.name));
  const available = mcpTools.map((tool) => {
    const memberships = [];
    const skill = toolSkill(tool.name);
    if (skill) memberships.push(`skill: ${skill}`);
    if (coreNames.has(tool.name)) memberships.push('core (always loaded)');
    return `${tool.name} (${memberships.join(', ') || 'unassigned'})`;
  });
  const suggestions = suggestToolNames(
    String(name),
    mcpTools.map((tool) => tool.name),
  );
  const didYouMean = suggestions.length ? ` Did you mean ${suggestions.join(', ')}?` : '';
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `Unknown tool "${name}".${didYouMean} Valid tools and their skills: ${available.join(', ')}.`,
      },
    ],
  };
}

function batchEditErrorResult(problem) {
  const failedTools = [
    ...new Set([...problem.matchAll(/operation \d+ \(([a-z0-9_]+)\):/g)].map((match) => match[1])),
  ];
  return {
    isError: true,
    content: [
      { type: 'text', text: problem },
      ...failedTools.map((name) => ({ type: 'text', text: schemaHelp(name) })),
    ],
  };
}

/**
 * How long a skill search or load waits for the index before the bundled skills answer instead.
 * Short, since the editor runs one command at a time: a search behind a long export falls back.
 */
const SKILL_INDEX_TIMEOUT_MS = Number(process.env.MCP_SKILL_INDEX_TIMEOUT_MS || 8000);

const textResult = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

/**
 * Asks the skill index (the AI service's /api/ai/skills, on Postgres with pgvector) through the
 * editor tab, which calls it as the signed-in user: this server has no sign-in of its own. The
 * index finds by meaning as well as keywords and holds the user's own skills (my/…).
 * { ok: true, value } with an answer; { ok: false, notFound?, reason } when there is no editor,
 * an editor older than this server, no AI service, or an index that isn't ready.
 */
async function askSkillIndex(method, params) {
  if (!bridge.status().connectedTabs) return { ok: false, reason: 'no editor tab is connected' };
  try {
    const value = await bridge.call(method, params, { timeoutMs: SKILL_INDEX_TIMEOUT_MS });
    if (value && typeof value === 'object' && value.index === true) return { ok: true, value };
    return { ok: false, reason: 'the skill index is not ready' };
  } catch (err) {
    return { ok: false, notFound: /no skill called/i.test(err.message), reason: err.message };
  }
}

const MY_PREFIX = 'my/';
const DESIGN_PREFIX = 'design/';

// Each tool is defined once in @vexo/editor-tools, for both this server and the in-app assistant.
// Most forward to the editor command named by `method`; these have their own handlers.
const handlers = {
  editor_status: async () => {
    const status = bridge.status();
    if (!status.connectedTabs) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ...status,
                hint: status.error
                  ? undefined
                  : 'Start the editor (npm run dev:frontend in the project root) and open http://localhost:3000 in a browser.',
              },
              null,
              2,
            ),
          },
        ],
      };
    }
    try {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { ...status, editor: await bridge.call('status', {}, { toolId: 'editor_status' }) },
              null,
              2,
            ),
          },
        ],
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
  },
  export_mp4: async () => {
    try {
      const { filename, mimeType, base64 } = await bridge.call(
        'exportMp4',
        {},
        { toolId: 'export_mp4' },
      );
      return {
        content: [
          {
            type: 'resource',
            resource: {
              uri: `vexo-export://${encodeURIComponent(filename)}`,
              mimeType,
              blob: base64,
            },
          },
          { type: 'text', text: `Exported ${filename}` },
        ],
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
  },
  export_subtitles: async (args) => {
    try {
      const { filename, mimeType, text, cues } = await bridge.call('exportSubtitles', args, {
        toolId: 'export_subtitles',
      });
      return {
        content: [
          {
            type: 'resource',
            resource: { uri: `vexo-export://${encodeURIComponent(filename)}`, mimeType, text },
          },
          { type: 'text', text: `Exported ${filename} (${cues} cues)` },
        ],
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
  },
  screenshot: async (args) => {
    try {
      const { png, width, height } = await bridge.call('screenshot', args, {
        toolId: 'screenshot',
      });
      return {
        content: [
          { type: 'image', data: png, mimeType: 'image/png' },
          { type: 'text', text: `${width}×${height} canvas pixels` },
        ],
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
  },
  add_supertonic_narration: async ({ voice = 'F1', ...args }) =>
    run('addAudioClip', { ...args, voice: `supertonic:${voice}` }, 'add_supertonic_narration'),
  add_kokoro_narration: async ({ voice = 'af_heart', ...args }) =>
    run('addAudioClip', { ...args, voice: `kokoro:${voice}` }, 'add_kokoro_narration'),
  // batch_edit's schema leaves each operation's args open (repeating every shape schema in it
  // would double its size), so each operation is checked against its own tool's schema here
  batch_edit: async (args) => {
    const problem = checkBatchEdit('mcp', args.operations);
    if (problem) return batchEditErrorResult(problem);
    return run('batchEdit', args, 'batch_edit');
  },
  load_skill: async ({ name, sections }, state) => {
    const key = sections?.length ? `${name}#${sections.join(',')}` : name;
    if (state.loadedSkills.has(name) || state.loadedSkills.has(key)) {
      return { content: [{ type: 'text', text: `Skill ${name} is already loaded.` }] };
    }
    const own = name.startsWith(MY_PREFIX);
    // the user's own skills, and parts of a design skill, come from the index; editor areas and
    // whole design skills from the bundled catalog (which has them all)
    if (own || (sections?.length && name.startsWith(DESIGN_PREFIX))) {
      const found = await askSkillIndex('loadSkillIndex', {
        name,
        ...(sections?.length ? { sections } : {}),
        ...state.offered.get(name),
      });
      if (found.ok) {
        const { index: _index, ...skill } = found.value;
        state.loadedSkills.add(key);
        return textResult(skill);
      }
      if (own)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: found.notFound
                ? `The user has no skill called ${name.slice(MY_PREFIX.length)}. search_skills finds their skills (results marked mine).`
                : `The user's own skills (my/…) come from the skill index, which is unavailable (${found.reason}). Use the built-in skills meanwhile.`,
            },
          ],
        };
      // a design skill's parts with no index: the bundled catalog loads it whole
    }
    const skill = loadSkill(name, 'mcp');
    if (!skill)
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Unknown skill: ${name}. Give ${SKILL_NAME_HINT}.`,
          },
        ],
      };
    state.loadedSkills.add(name);
    // the index counts design skills served from the bundled copy too (never waits on it)
    if (name.startsWith(DESIGN_PREFIX) && bridge.status().connectedTabs)
      bridge
        .call('recordSkillLoad', { name, ...state.offered.get(name) }, { timeoutMs: SKILL_INDEX_TIMEOUT_MS })
        .catch(() => undefined);
    return textResult(skill);
  },
  search_skills: async ({ query, limit }, state) => {
    const found = await askSkillIndex('searchSkillIndex', { query, limit: Math.min(limit ?? 5, 20) });
    if (!found.ok) return textResult(searchSkills(query, limit));
    const { searchId, results = [] } = found.value;
    const hits = results.map(({ score: _score, ref, ...hit }, i) => {
      if (searchId) state.offered.set(ref, { searchId, rank: i + 1 });
      return { load: ref, ...hit };
    });
    // editor areas (tool guides) aren't in the index: the bundled search finds those
    const areas = searchSkills(query, 3).results.filter(
      (hit) => !String(hit.load).startsWith(DESIGN_PREFIX),
    );
    return textResult({
      query,
      results: hits,
      ...(areas.length ? { editorAreas: areas } : {}),
      note: hits.length
        ? 'match is the passage that fit best. load_skill({ name, sections: [match.section] }) loads that part; leave sections out for the whole guide. mine marks the user\'s own skills.'
        : 'No match. load_skill("design") lists every design and profession category.',
    });
  },
  call_tool: async ({ name: asked, args = {} }, state) => {
    // common guesses (delete_page, remove_shapes) run the tool they mean
    const name = resolveToolAlias(asked, (target) =>
      mcpTools.some((candidate) => candidate.name === target),
    );
    if (!mcpTools.some((candidate) => candidate.name === name)) return unknownToolResult(asked);
    const parsed = validateToolArgs(name, 'mcp', args);
    if (!parsed.success) return invalidArgsResult(name, parsed.error.issues);
    if (name === 'batch_edit') {
      const problem = checkBatchEdit('mcp', parsed.data.operations);
      if (problem) return batchEditErrorResult(problem);
    }
    const def = mcpTools.find((candidate) => candidate.name === name);
    if (!def) return unknownToolResult(name);
    const result = await (handlers[name] ?? ((input) => run(def.method, input, name)))(parsed.data);
    return withGuidance(
      result,
      name,
      parsed.data,
      state,
      name === asked ? `Tool ${name} result.` : `Tool ${name} result (called as ${asked}).`,
    );
  },
};
for (const { name, method, ...config } of coreMcpTools) {
  server.registerTool(name, config, async (args, state) => {
    const parsed = validateToolArgs(name, 'mcp', args);
    if (!parsed.success) return invalidArgsResult(name, parsed.error.issues);
    if (name === 'batch_edit') {
      const problem = checkBatchEdit('mcp', parsed.data.operations);
      if (problem) return batchEditErrorResult(problem);
    }
    const result = await (handlers[name] ?? ((input) => run(method, input, name)))(parsed.data);
    return withGuidance(result, name, parsed.data, state);
  });
}
server.registerTool(
  'load_skill',
  {
    title: 'Load editor skill',
    description: "Load one area's guidance and member schemas.",
    inputSchema: {
      name: z
        .string()
        .min(1)
        .describe(`${SKILL_NAME_HINT}; or my/<name> for the user's own skills (search_skills marks them mine)`),
      sections: z
        .array(z.string().min(1))
        .max(20)
        .optional()
        .describe('Only these sections of a design/ or my/ skill, e.g. [match.section] from search_skills'),
    },
  },
  handlers.load_skill,
);
server.registerTool(
  'search_skills',
  {
    title: 'Search skills',
    description:
      'Find skills by meaning and keyword: editor areas, design, craft and profession guidance, and the user\'s own skills (e.g. "thumbnail", "lesson plan", "ducking"). Returns names to pass to load_skill.',
    inputSchema: {
      query: z.string().min(2),
      limit: z.number().int().min(1).max(30).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  handlers.search_skills,
);
server.registerTool(
  'call_tool',
  {
    title: 'Call editor tool',
    description: 'Run a validated editor tool by name with its arguments.',
    inputSchema: {
      // Keep the published enum, but allow unknown names through so the handler can return the
      // useful on-demand tool/skill index instead of the SDK's generic schema-validation error.
      name: z.string().meta({ enum: mcpTools.map((tool) => tool.name) }),
      args: z.record(z.string(), z.unknown()).default({}),
    },
  },
  handlers.call_tool,
);

await bridge.start();

let httpServer;
const shutdown = async () => {
  bridge.close();
  await httpServer?.close();
  process.exit(0);
};

if (TRANSPORT === 'http') {
  httpServer = await startHttpServer({
    port: HTTP_PORT,
    host: HTTP_HOST,
    allowedHosts: HTTP_ALLOWED_HOSTS,
    createServer,
    status: () => bridge.status(),
    log,
  });
} else if (TRANSPORT === 'stdio') {
  await createServer().connect(new StdioServerTransport());
  // the client closed its end: nothing left to serve
  process.stdin.on('close', shutdown);
} else {
  log(`unknown MCP_TRANSPORT "${TRANSPORT}"; use "stdio" or "http"`);
  process.exit(1);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
