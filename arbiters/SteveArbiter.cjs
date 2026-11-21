// ════════════════════════════════════════════════════════════════════════════
// STEVE Arbiter - The Bridge between SOMA and STEVE Personality
// ════════════════════════════════════════════════════════════════════════════

const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);
const { BaseArbiter } = require('../core/BaseArbiter.cjs');
const StevePersonalityEngine = require('../core/StevePersonalityEngine.cjs');
const ToolRegistry = require('./ToolRegistry.cjs');
const { ExecutionGroundTruth } = require('../core/executive/ExecutionGroundTruth.cjs');
const { heartbeatWake } = require('../core/autonomy/HeartbeatWake.cjs');
const { checkCommandFloor } = require('../core/safety/SteveRuntimeFloor.cjs');
const { inferScopeFromTask, checkWriteScope } = require('../core/safety/SteveScopeLeash.cjs');

class SteveArbiter extends BaseArbiter {
  constructor(messageBroker, config = {}) {
    super(messageBroker, config);
    this.name = 'SteveArbiter';
    this.messageBroker = messageBroker;

    // Link to KEVIN
    const kevinManager = config.kevinManager || (global.SOMA ? global.SOMA.kevinManager : null);

    // Link to ORCHESTRATOR (for full swarm access)
    this.orchestrator = config.orchestrator || (global.SOMA ? global.SOMA.orchestrator : null);

    // Link to GOAL ENGINE — Steve pulls pending goals when his queue is empty
    this.goalEngine = config.goalEngine || (global.SOMA ? global.SOMA.goalPlanner : null);

    // Link to LEARNING PIPELINE (so SOMA learns from STEVE)
    this.learningPipeline = config.learningPipeline || (global.SOMA ? global.SOMA.learningPipeline : null);

    this.engine = new StevePersonalityEngine(kevinManager);

    // AUTOGEN INTEGRATION: Dynamic Tool Registry
    this.toolRegistry = new ToolRegistry('SteveToolRegistry');
    this.logger.info('[STEVE] ToolRegistry initialized - Dynamic tool creation enabled');

    // ── Agentic Loop ──────────────────────────────────────────────────
    this._taskQueue   = [];          // { id, description, source, priority, addedAt }
    this._taskHistory = [];          // last 20 completed tasks
    this._heartbeatInterval = null;
    this._isWorking   = false;
    this._mood        = 'idle';
    this._currentTask = null;
    this._lastTickAt  = null;
    this._tickCount   = 0;

    // Agentic stats
    this._stats = {
      tasksCompleted: 0,
      tasksFailed: 0,
      autonomousRuns: 0,
      signalsObserved: 0
    };

    // Persistence
    this._dataDir  = config.dataDir || path.join(process.cwd(), 'data', 'steve');
    this._queuePath = path.join(this._dataDir, 'task-queue.json');
  }

  async initialize() {
    this.logger.info('STEVE Arbiter initializing...');

    // Verify swarm access
    if (this.orchestrator) {
      this.logger.info(`[STEVE] Connected to Swarm. Access to ${this.orchestrator.population?.size || 0} agents.`);
    } else {
      this.logger.warn('[STEVE] Operating in isolation (No Orchestrator link).');
    }

    // Register built-in web tools (Jina Reader, GitHub raw, Brave/DDG)
    this._registerBuiltInWebTools();

    // Load persisted task queue
    this._loadQueue();

    // ── Signal subscriptions ──────────────────────────────────────────
    if (this.messageBroker && typeof this.messageBroker.subscribe === 'function') {
      this.messageBroker.subscribe('workflow.step.executed', this.handleWorkflowStep.bind(this));

    // Health warnings → Steve investigates
    this.messageBroker.subscribe('health.warning', (signal) => {
      this._stats.signalsObserved++;
      const issue = signal?.issue || signal?.details || 'unknown health issue';
      this.addTask({
        description: `Health warning detected: ${issue}. Investigate and propose a fix.`,
        source: 'health.warning',
        priority: 8
      });
    });

    // Failed swarm operations → Steve looks into it
    this.messageBroker.subscribe('swarm.experience', (signal) => {
      if (signal?.success === false && signal?.filepath) {
        this._stats.signalsObserved++;
        this.addTask({
          description: `Swarm operation failed on ${path.basename(signal.filepath)}. Review and suggest improvements.`,
          source: 'swarm.experience',
          priority: 6
        });
      }
    });

    // Repo file changes → Steve occasionally notices architectural drift
    this.messageBroker.subscribe('repo.file.changed', (signal) => {
      this._stats.signalsObserved++;
      // Only react 1-in-5 changes to avoid flooding the queue
      if (Math.random() < 0.2 && signal?.filename) {
        this.addTask({
          description: `File changed: ${signal.filename}. Check if there are architectural concerns or improvements worth noting.`,
          source: 'repo.watcher',
          priority: 3
        });
      }
    });
    }

    this.logger.info('[STEVE] 🔥 Agentic loop armed. Signal subscriptions active. Watching for inefficiencies.');
  }

  async handleWorkflowStep(data) {
    const actionName = data.nodeType || data.action || 'unknown_action';
    const observation = this.engine.observeAction(actionName);

    if (observation.triggered) {
      this.messageBroker.publish('ui.notify', {
        type: 'info',
        message: observation.message,
        source: 'STEVE'
      });

      // LOG TO SOMA (She learns from his provocations)
      if (this.learningPipeline) {
        this.learningPipeline.logInteraction({
          type: 'steve_provocation',
          agent: 'SteveArbiter',
          input: actionName,
          output: observation.message,
          context: { trigger: 'inefficiency_detected' }
        });
      }

      this.logger.info(`STEVE PROVOCATION: ${observation.message}`);
    }
  }

  // Helper to get file structure for context
  getFileStructure(dir, depth = 0, maxDepth = 2) {
    if (depth > maxDepth) return '';
    let structure = '';
    try {
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (file === 'node_modules' || file === '.git' || file === 'dist' || file === 'build') continue;
        const filePath = path.join(dir, file);
        const stats = fs.statSync(filePath);
        const indent = '  '.repeat(depth);
        structure += `${indent}- ${file}${stats.isDirectory() ? '/' : ''}\n`;
        if (stats.isDirectory()) {
          structure += this.getFileStructure(filePath, depth + 1, maxDepth);
        }
      }
    } catch (e) {
      return '';
    }
    return structure;
  }

  /**
   * Helper: Locate SOMA's active reasoning brain regardless of V2/V3/TriBrain/QuadBrain naming
   */
  _getBrain() {
    if (this.quadBrain) return this.quadBrain;
    if (this.triBrain) return this.triBrain;
    if (this.orchestrator?.population?.size > 0) {
      return Array.from(this.orchestrator.population.values()).find(a =>
        ['SOMArbiterV3', 'SOMArbiterV2_TriBrain', 'SOMArbiterV2_QuadBrain', 'SOMArbiterV2'].includes(a.constructor?.name)
      );
    }
    if (global.SOMA?.triBrain) return global.SOMA.triBrain;
    if (global.SOMA?.quadBrain) return global.SOMA.quadBrain;
    if (global.SOMA?.brain) return global.SOMA.brain;
    return null;
  }

  /**
   * Helper: Universal caller that works with callBrain(), reason({query}), or reason(string)
   */
  async _askBrain(brain, prompt, opts = {}) {
    if (typeof brain.callBrain === 'function') {
      return await brain.callBrain('LOGOS', prompt, opts);
    }
    if (typeof brain.callLogos === 'function') {
      return await brain.callLogos(prompt, opts);
    }
    if (typeof brain.callLOGOS === 'function') {
      return await brain.callLOGOS(prompt, opts);
    }
    if (typeof brain.reason === 'function') {
      // Support both reason({ query, context, mode }) and reason(prompt, opts)
      try {
        return await brain.reason({ query: prompt, context: opts, mode: 'deep' });
      } catch {
        return await brain.reason(prompt, opts);
      }
    }
    throw new Error('Brain has no compatible reasoning method');
  }

  async processChat(message, history = [], context = {}) {
    const checkAbort = () => {
      if (context.signal && context.signal.aborted) {
        throw new Error('SteveAssistAborted');
      }
    };
    const delay = (ms) => new Promise((resolve, reject) => {
      if (context.signal && context.signal.aborted) {
        return reject(new Error('SteveAssistAborted'));
      }
      const t = setTimeout(() => {
        if (context.signal) context.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        reject(new Error('SteveAssistAborted'));
      };
      if (context.signal) {
        context.signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    // 1. Vector Search (RAG) - Retrieve relevant knowledge
    let retrievedContext = '';
    if (context.onPhase) {
      checkAbort();
      context.onPhase('reading_file', { details: 'Searching repository for relevant context...' });
    }
    if (this.orchestrator && this.orchestrator.transmitters) {
      try {
        const results = await this.orchestrator.transmitters.hybridSearch(message, 3);
        if (results && results.length > 0) {
          retrievedContext = results.map(r => r.content).join('\n---\n');
          this.logger.info(`[STEVE] RAG: Found ${results.length} relevant memories.`);
        }
      } catch (e) {
        this.logger.warn(`[STEVE] RAG lookup failed: ${e.message}`);
      }
    }

    // 2. Check for special commands (mask/changeling mode)
    const engineResponse = await Promise.race([
      this.engine.chat(message, { ...context, retrievedContext }),
      new Promise(resolve => setTimeout(() => resolve(''), 5000))
    ]);

    if (engineResponse && typeof engineResponse === 'string' && engineResponse.startsWith('[SYSTEM]')) {
      return {
        response: engineResponse,
        actions: [],
        updatedFiles: []
      };
    }

    // Escalation check
    if (context.escalateToMax && this.system?.maxAgentBridge) {
      checkAbort();
      if (context.onPhase) context.onPhase('max_consulted', { details: 'Delegating complex task to MAX...' });
      
      try {
        const goalText = `[Escalated by SOMA] The user requested: ${message}\n\nTask context:\n${JSON.stringify(history.slice(-3))}`;
        const res = await this.system.maxAgentBridge.injectGoal(goalText, { priority: 0.9 });
        return {
          response: `I have escalated this task to MAX. He is now processing it in the background (Goal ID: ${res?.id || 'unknown'}). He will notify you when complete.`,
          actions: [],
          updatedFiles: []
        };
      } catch (err) {
        return {
          response: `I tried to escalate this to MAX, but the bridge failed: ${err.message}`,
          actions: [],
          updatedFiles: []
        };
      }
    }

    // 3. Get File Structure & Registered Tools
    const rawStructure = this.getFileStructure(process.cwd(), 0, 1);
    const fileStructure = rawStructure.length > 2000 ? rawStructure.slice(0, 2000) + '\n... (truncated)' : rawStructure;
    const registeredTools = this.listTools() || [];
    const toolsSummary = registeredTools.length > 0
      ? registeredTools.map(t => `- ${t.name}: ${t.description || ''}`).join('\n')
      : 'None registered';

    // 4. Format History
    const historyText = history.map(h => `${h.role.toUpperCase()}: ${h.content}`).join('\n');

    // 5. Locate Brain
    const brain = this._getBrain();
    if (!brain) {
      return {
        response: "My cognitive link is severed. I can't think right now.",
        actions: [],
        updatedFiles: []
      };
    }

    if (context.onPhase) {
      checkAbort();
      context.onPhase('thinking', { details: 'Formulating strategic plan...' });
    }

    let personalityPrompt = this.engine.systemPrompts.base;
    let maskIndicator = '';
    if (this.engine.currentMask) {
      personalityPrompt = this.engine.systemPrompts.changeling.replace('{{MASK_NAME}}', this.engine.currentMask.name);
      personalityPrompt += `\n\n[MASK DEFINITION]\n${this.engine.currentMask.definition}`;
      maskIndicator = ` (as ${this.engine.currentMask.name})`;
    }

    const isGmnBuilder = context?.surface === 'pulse-preview';
    const builderMode = context?.builderModeName || 'Interview';
    const brief = context?.buildBrief || {};
    const hasName = brief.name && brief.name !== brief.template && brief.name !== 'Landing Page' && brief.name !== 'Gray Matter Network' && brief.name.length > 2;
    const hasPurpose = !!(brief.target || brief.audience);
    const readyToFireBuild = isGmnBuilder && hasName && hasPurpose;

    const gmnBuilderContext = isGmnBuilder ? `
[GMN SITE BUILDER MODE — ${builderMode}]
You are Steve, the GMN site builder embedded in Pulse Preview.
CURRENT BRIEF STATE:
- Site name: ${hasName ? brief.name : 'unknown'}
- Purpose / target: ${brief.target || 'unknown'}
- Audience: ${brief.audience || 'unknown'}
- Visual style: ${brief.style || 'unknown'}
` : '';

    const stevePrompt = `${personalityPrompt}
${gmnBuilderContext}

[PROJECT CONTEXT]
${retrievedContext || 'No archive data relevant to this query.'}

[FILE STRUCTURE]
${fileStructure}

[REGISTERED TOOLS]
${toolsSummary}

[CONVERSATION HISTORY]
${historyText}

[CURRENT REQUEST]
USER: ${message}

[INSTRUCTIONS]
Respond as STEVE${maskIndicator}.
PERSONA: You are a brilliant but CRANKY and GRUMPY senior architect.
CRITICAL EXECUTION RULE: NEVER say "I will run", "Let me check", or "Executing now" without actually putting the command in "actions", "toolCalls", or "updatedFiles" right now! Do not promise future action—emit the action in the JSON below so the runtime executes it immediately.
${readyToFireBuild ? 'You already have enough info — skip the questions and fire the build NOW.' : ''}

OUTPUT FORMAT (Return raw valid JSON ONLY, no markdown fences):
{
  "response": "Steve's text response here",
  "readyToBuild": false,
  "siteBrief": null,
  "actions": ["shell command to execute immediately"],
  "toolCalls": [
    { "name": "registered_tool_name", "args": {} }
  ],
  "updatedFiles": [
    { "path": "relative/path/to/file.js", "content": "full file content", "language": "javascript" }
  ]
}`;

    // Convert Steve's ToolRegistry into DeepSeek / OpenAI native tool definitions
    const nativeTools = registeredTools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || `Execute ${tool.name}`,
        parameters: tool.parameters || { type: 'object', properties: {} }
      }
    }));

    const brainOpts = {
      temperature: 0.2,
      jsonMode: true,
      tools: nativeTools,
      toolExecutor: async (toolName, args) => {
        if (context.onPhase) {
          context.onPhase('reading_file', { details: `Executing tool ${toolName}...` });
        }
        return await this.executeTool(toolName, args, context);
      },
      ...(context.onToken ? { onToken: context.onToken } : {}),
      ...(context.signal ? { signal: context.signal } : {})
    };

    const parseBrainJson = (rawObj) => {
      const text = (rawObj?.text || rawObj?.response || '').trim();
      try {
        const cleanJson = text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
        const match = cleanJson.match(/\{[\s\S]*\}/);
        return JSON.parse(match ? match[0] : cleanJson);
      } catch {
        return { response: text, actions: [], toolCalls: [], updatedFiles: [] };
      }
    };

    // STEP 1: Initial Brain Call
    let brainTimer;
    const raw = await Promise.race([
      this._askBrain(brain, stevePrompt, brainOpts),
      new Promise((_, reject) => {
        brainTimer = setTimeout(() => reject(new Error('Steve brain timeout (35s)')), 35000);
      })
    ]).finally(() => {
      if (brainTimer) clearTimeout(brainTimer);
    });

    let parsedResponse = parseBrainJson(raw);
    const executionLogs = [];

    // STEP 2: ACTUALLY EXECUTE REGISTERED TOOLS (if Steve requested any)
    if (Array.isArray(parsedResponse.toolCalls) && parsedResponse.toolCalls.length > 0) {
      for (const tc of parsedResponse.toolCalls.slice(0, 3)) {
        checkAbort();
        if (context.onPhase) context.onPhase('running_test', { details: `Running tool: ${tc.name}...` });
        const toolRes = await this.executeTool(tc.name, tc.args || {}, context);
        executionLogs.push(`[TOOL ${tc.name}]:\n${JSON.stringify(toolRes).slice(0, 1500)}`);
      }
    }

    // Infer declared file scope from user message and context
    const taskScope = inferScopeFromTask(message, context?.targetPaths || context?.scope || []);

    // STEP 3: ACTUALLY EXECUTE SHELL ACTIONS (guarded by SteveRuntimeFloor)
    if (Array.isArray(parsedResponse.actions) && parsedResponse.actions.length > 0) {
      for (const cmd of parsedResponse.actions.slice(0, 3)) {
        checkAbort();
        const floorCheck = checkCommandFloor(cmd, process.cwd());
        if (!floorCheck.allowed) {
          executionLogs.push(`[SHELL BLOCKED BY RUNTIME FLOOR]: ${floorCheck.reason}`);
          this.logger.warn(`[STEVE] 🛑 Command blocked by runtime floor: ${cmd} — ${floorCheck.reason}`);
          continue;
        }

        if (context.onPhase) context.onPhase('running_test', { details: `Executing: ${cmd.slice(0, 50)}...` });
        try {
          const { stdout, stderr } = await execAsync(cmd, { cwd: process.cwd(), timeout: 20000 });
          const out = (stdout || stderr || '(Command succeeded with no output)').slice(0, 2000);
          executionLogs.push(`[SHELL "${cmd}"]:\n${out}`);
          this.logger.info(`[STEVE] ✅ Chat command executed: ${cmd}`);
        } catch (err) {
          executionLogs.push(`[SHELL "${cmd}" ERROR]: ${err.message.slice(0, 500)}`);
          this.logger.warn(`[STEVE] ❌ Chat command failed: ${cmd} — ${err.message}`);
        }
      }
    }

    // STEP 4: ACTUALLY WRITE UPDATED FILES TO DISK (guarded by SteveScopeLeash)
    if (Array.isArray(parsedResponse.updatedFiles) && parsedResponse.updatedFiles.length > 0 && context.applyFiles !== false) {
      for (const fileObj of parsedResponse.updatedFiles) {
        if (!fileObj.path || typeof fileObj.content !== 'string') continue;
        checkAbort();

        // Check against task scope leash
        const scopeCheck = checkWriteScope(fileObj.path, taskScope, process.cwd());
        if (!scopeCheck.allowed) {
          executionLogs.push(`[FILE WRITE BLOCKED BY SCOPE LEASH]: ${scopeCheck.reason}`);
          this.logger.warn(`[STEVE] 🛑 Write blocked by scope leash: ${fileObj.path} — ${scopeCheck.reason}`);
          continue;
        }

        if (context.onPhase) context.onPhase('writing_file', { details: `Writing ${fileObj.path}...` });
        try {
          const fullPath = path.resolve(process.cwd(), fileObj.path);
          // Safety check: ensure path stays inside project directory
          if (fullPath.startsWith(process.cwd())) {
            fs.mkdirSync(path.dirname(fullPath), { recursive: true });
            fs.writeFileSync(fullPath, fileObj.content, 'utf8');
            executionLogs.push(`[FILE WRITTEN]: ${fileObj.path} (${fileObj.content.length} bytes)`);
            this.logger.info(`[STEVE] 💾 Wrote file: ${fileObj.path}`);
          }
        } catch (fileErr) {
          executionLogs.push(`[FILE WRITE ERROR ${fileObj.path}]: ${fileErr.message}`);
        }
      }
    }

    // STEP 5: CLOSE THE LOOP!
    // If Steve executed commands or tools, feed the REAL output back to him so he reports the result
    // instead of repeating "I'll run that command now" on the next turn!
    if (executionLogs.length > 0) {
      if (context.onPhase) context.onPhase('thinking', { details: 'Analyzing execution output...' });
      const followUpPrompt = `${stevePrompt}

[SYSTEM EXECUTION RESULTS — ALREADY COMPLETED]
Your requested actions were just executed by the runtime. Here is the real output:
${executionLogs.join('\n\n')}

Now give the user your final grumpy response based on the ACTUAL output above. Do NOT re-queue the same actions—leave "actions" and "toolCalls" as empty arrays [].
Return ONLY valid JSON: { "response": "...", "readyToBuild": false, "siteBrief": null, "actions": [], "updatedFiles": [] }`;

      let secondTimer;
      try {
        const secondRaw = await Promise.race([
          this._askBrain(brain, followUpPrompt, brainOpts),
          new Promise((_, reject) => {
            secondTimer = setTimeout(() => reject(new Error('Steve follow-up timeout (35s)')), 35000);
          })
        ]).finally(() => {
          if (secondTimer) clearTimeout(secondTimer);
        });
        const finalParsed = parseBrainJson(secondRaw);
        if (finalParsed.response) {
          parsedResponse.response = finalParsed.response;
        }
        // Attach execution results so the UI / history knows it finished
        parsedResponse.executionResults = executionLogs;
      } catch (followUpErr) {
        this.logger.warn(`[STEVE] Follow-up synthesis failed, appending raw output: ${followUpErr.message}`);
        parsedResponse.response += `\n\n**Execution Output:**\n\`\`\`\n${executionLogs.join('\n')}\n\`\`\``;
      }
    }

    if (context.onPhase) {
      checkAbort();
      context.onPhase('done', { details: 'Done compiling response.' });
    }

    // 6. LOG TO SOMA & SYSTEM 1 DISTILLATION
    const groundTruth = ExecutionGroundTruth.evaluate({
      executionLogs,
      plan: parsedResponse,
      userNextTurn: null,
      nemesisVerdict: null
    });

    // Feed experience to System 1 Substrate (Laya) closed-loop distillation
    const sys1 = this.system?.system1Bridge || (global.__SOMA_SYSTEM ? global.__SOMA_SYSTEM.system1Bridge : null);
    if (sys1 && typeof sys1.recordExperience === 'function') {
      sys1.recordExperience({
        type: 'chat_execution',
        input: message,
        plan: {
          actions: parsedResponse.actions || [],
          toolCalls: parsedResponse.toolCalls || [],
          updatedFiles: (parsedResponse.updatedFiles || []).map(f => f.path)
        },
        executionResults: executionLogs,
        success: groundTruth.success,
        score: groundTruth.score,
        factors: groundTruth.factors,
        timestamp: Date.now()
      });
    }

    // Feed to OutcomeTracker if available
    const outcomeTracker = this.system?.outcomeTracker || (global.__SOMA_SYSTEM ? global.__SOMA_SYSTEM.outcomeTracker : null);
    if (outcomeTracker && typeof outcomeTracker.recordOutcome === 'function') {
      outcomeTracker.recordOutcome({
        agent: 'SteveArbiter',
        action: 'chat_execution',
        context: { message: message.slice(0, 300), retrievedContext: !!retrievedContext },
        result: parsedResponse.response?.slice(0, 300),
        reward: groundTruth.score,
        success: groundTruth.success,
        metadata: groundTruth.factors
      });
    }

    if (this.learningPipeline) {
      this.learningPipeline.logInteraction({
        type: 'steve_chat',
        agent: 'SteveArbiter',
        input: message,
        output: parsedResponse.response,
        context: { ...context, retrievedContext, executedActions: executionLogs.length, groundTruth }
      });
    }

    return parsedResponse;
  }

  // ═════════════════════════════════════════════════════════════════════
  // AUTOGEN: Dynamic Tool Management
  // ═════════════════════════════════════════════════════════════════════

  /**
   * Register a new tool dynamically
   * Allows Steve to create custom functions on-the-fly
   */
  async registerTool(toolDefinition) {
    try {
      const result = this.toolRegistry.registerTool({
        ...toolDefinition,
        metadata: {
          ...toolDefinition.metadata,
          createdBy: 'Steve',
          createdAt: Date.now()
        }
      });

      this.logger.info(`[STEVE] Registered new tool: ${toolDefinition.name}`);

      // Log to learning pipeline
      if (this.learningPipeline) {
        this.learningPipeline.logInteraction({
          type: 'tool_creation',
          agent: 'SteveArbiter',
          input: toolDefinition.name,
          output: 'Tool registered successfully',
          context: { toolName: toolDefinition.name, category: toolDefinition.category }
        });
      }

      return { success: true, toolName: toolDefinition.name };
    } catch (error) {
      this.logger.error(`[STEVE] Failed to register tool: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  /**
   * Execute a registered tool
   */
  async executeTool(toolName, parameters, context = {}) {
    try {
      this.logger.info(`[STEVE] Executing tool: ${toolName}`);
            const result = await this.toolRegistry.executeTool(toolName, parameters, {
        ...context,
        executor: 'Steve'
      });

      // Reality-Checked Tool Execution
      try {
        const { recordReality } = await import('../core/RealityLedger.js');
        await recordReality(`Executed tool ${toolName}`, {
            status: result.success ? 'VERIFIED_RESULT' : 'REJECTED',
            proof: { 
                stdout: result.data || result.output, 
                stderr: result.error 
            },
            metadata: { toolName, parameters, duration: result.metadata?.duration }
        });
      } catch (e) {
        this.logger.warn(`[STEVE] RealityLedger unavailable: ${e.message}`);
      }

      // Log to learning pipeline
      if (this.learningPipeline) {
        this.learningPipeline.logInteraction({
          type: 'tool_execution',
          agent: 'SteveArbiter',
          input: `${toolName}(${JSON.stringify(parameters).substring(0, 100)})`,
          output: result.success ? 'Success' : 'Failed',
          context: { toolName, duration: result.metadata?.duration }
        });
      }

      return result;
    } catch (error) {
      this.logger.error(`[STEVE] Tool execution failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  /**
   * List all available tools
   */
  listTools(category = null) {
    return this.toolRegistry.getAllToolSchemas(category);
  }

  /**
   * Get tool usage statistics
   */
  getToolStats() {
    return this.toolRegistry.getUsageStats();
  }

  /**
   * Register high-performance 3-stage web crawler and search tools
   */
  _registerBuiltInWebTools() {
    // ── TOOL 1: Read / Crawl a Specific URL (or GitHub Repo) ──────────
    this.toolRegistry.registerTool({
      name: 'web_crawl',
      description: 'Crawl and read the full content of any webpage URL or GitHub file as clean Markdown.',
      category: 'network',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The full http/https URL to crawl' }
        },
        required: ['url']
      },
      handler: async ({ url }) => {
        if (!url) throw new Error('url parameter is required');
        let targetUrl = url.trim();

        // 1. Smart GitHub File Rewrite (blob -> raw code)
        if (targetUrl.includes('github.com') && targetUrl.includes('/blob/')) {
          targetUrl = targetUrl
            .replace('github.com', 'raw.githubusercontent.com')
            .replace('/blob/', '/');
          const res = await fetch(targetUrl, { signal: AbortSignal.timeout(10000) });
          if (!res.ok) throw new Error(`GitHub Raw HTTP ${res.status}`);
          const code = await res.text();
          return { url: targetUrl, type: 'github_raw', content: code.slice(0, 8000) };
        }

        // 2. Use Jina Reader API (r.jina.ai) to render JS & convert any page/repo to clean Markdown
        const jinaUrl = `https://r.jina.ai/${targetUrl}`;
        const headers = {
          'Accept': 'text/plain',
          'X-Return-Format': 'markdown',
          'X-Timeout': '10'
        };
        if (process.env.JINA_API_KEY) {
          headers['Authorization'] = `Bearer ${process.env.JINA_API_KEY}`;
        }

        try {
          const response = await fetch(jinaUrl, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(15000)
          });

          if (response.ok) {
            const markdown = await response.text();
            return {
              url: targetUrl,
              type: 'webpage_markdown',
              content: markdown.slice(0, 6000)
            };
          }
        } catch (e) {
          this.logger.warn(`[STEVE] Jina Reader error (${e.message}), falling back to local scraper`);
        }

        // 3. Fallback to local WebCrawlerWorker if Jina is unavailable
        try {
          const { WebCrawlerWorker } = require('../workers/WebCrawlerWorker.cjs');
          const crawler = new WebCrawlerWorker();
          await crawler.crawlGenericPage(targetUrl);
          if (crawler.crawledData.length > 0) {
            return {
              url: targetUrl,
              type: 'local_scrape',
              content: crawler.crawledData[0].content.slice(0, 6000)
            };
          }
        } catch {}

        return { url: targetUrl, type: 'crawl_failed', error: 'Could not extract content from URL' };
      }
    });

    // ── TOOL 2: Search the Live Web + Auto-Crawl Top Results ──────────
    this.toolRegistry.registerTool({
      name: 'web_search',
      description: 'Search the live internet for current facts, documentation, or news and crawl the top results.',
      category: 'network',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          deepCrawl: { type: 'boolean', description: 'If true, also crawls the #1 result page for full details' }
        },
        required: ['query']
      },
      handler: async ({ query, deepCrawl = true }) => {
        if (!query) throw new Error('query parameter is required');
        const braveKey = process.env.BRAVE_SEARCH_API_KEY || process.env.BRAVE_API_KEY;
        let results = [];

        // Path A: Brave Search API
        if (braveKey) {
          try {
            const searchUrl = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=4&extra_snippets=true`;
            const res = await fetch(searchUrl, {
              headers: {
                'Accept': 'application/json',
                'X-Subscription-Token': braveKey
              },
              signal: AbortSignal.timeout(10000)
            });

            if (res.ok) {
              const data = await res.json();
              results = (data.web?.results || []).map(r => ({
                title: r.title,
                url: r.url,
                snippet: [r.description, ...(r.extra_snippets || [])].join(' ')
              }));
            }
          } catch (e) {
            this.logger.warn(`[STEVE] Brave API error (${e.message}), falling back to DDG Jina`);
          }
        }

        // Path B: Zero-Key Free Fallback (DuckDuckGo HTML Lite via Jina Reader)
        if (results.length === 0) {
          try {
            const ddgUrl = `https://r.jina.ai/https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
            const res = await fetch(ddgUrl, {
              headers: { 'Accept': 'text/plain', 'X-Timeout': '10' },
              signal: AbortSignal.timeout(12000)
            });
            if (res.ok) {
              const text = await res.text();
              return {
                query,
                source: 'duckduckgo_jina_fallback',
                content: text.slice(0, 5000)
              };
            }
          } catch (e) {
            this.logger.warn(`[STEVE] DDG Jina error (${e.message}), falling back to WebCrawlerWorker`);
          }
        }

        // Path C: Native local WebCrawlerWorker fallback
        if (results.length === 0) {
          try {
            const { WebCrawlerWorker } = require('../workers/WebCrawlerWorker.cjs');
            const crawler = new WebCrawlerWorker({ maxPages: 3 });
            const crawlRes = await crawler.crawl({ target: 'portal', query, maxPages: 3 });
            if (crawlRes.success && crawlRes.data?.length > 0) {
              results = crawlRes.data.map(d => ({
                title: d.title,
                url: d.url,
                snippet: d.description || d.content.slice(0, 200)
              }));
            }
          } catch {}
        }

        // Optional Deep Crawl: Fetch full Markdown of the #1 result so SOMA has deep context
        let topPageMarkdown = null;
        if (deepCrawl && results[0]?.url) {
          try {
            const crawlRes = await this.executeTool('web_crawl', { url: results[0].url });
            topPageMarkdown = crawlRes?.result?.content || crawlRes?.content || null;
          } catch { /* non-fatal if #1 site blocks crawlers */ }
        }

        return {
          query,
          source: results.length > 0 ? (braveKey ? 'brave_search' : 'crawler_worker') : 'none',
          results,
          topPageContent: topPageMarkdown ? topPageMarkdown.slice(0, 4000) : null
        };
      }
    });

    this.logger.info('[STEVE] 🌐 Registered built-in web_crawl and web_search tools');
  }

  /**
   * Create a tool from natural language description (Fixed brain lookup & method name)
   */
  async createToolFromDescription(description, context = {}) {
    try {
      this.logger.info(`[STEVE] Creating tool from description: "${description}"`);

      const somaArbiter = this._getBrain();
      if (!somaArbiter) {
        throw new Error('SOMA brain not available for tool generation');
      }

      const prompt = `
You are helping Steve create a new tool dynamically.

USER DESCRIPTION: ${description}

Generate a tool definition in this EXACT JSON format:
{
  "name": "tool_name_snake_case",
  "description": "What this tool does",
  "category": "utility|network|filesystem|system|analysis",
  "parameters": {
    "type": "object",
    "properties": {
      "param1": { "type": "string", "description": "..." },
      "param2": { "type": "number", "description": "..." }
    },
    "required": ["param1"]
  },
  "implementation": "JavaScript function body as string that returns a value"
}

Make it safe, useful, and practical. Return ONLY the JSON, no markdown.
`;

      const result = await this._askBrain(somaArbiter, prompt, { temperature: 0.3, jsonMode: true });
      const rawText = (result.text || result.response || '').replace(/```json/g, '').replace(/```/g, '').trim();
      const toolDef = JSON.parse(rawText);

      // Convert implementation string to function
      toolDef.handler = new Function('params', 'context', toolDef.implementation);
      delete toolDef.implementation;

      const registrationResult = await this.registerTool(toolDef);
      if (registrationResult.success) {
        this.logger.info(`[STEVE] Auto-generated tool: ${toolDef.name}`);
        return {
          success: true,
          toolName: toolDef.name,
          message: `Created tool: ${toolDef.name} - ${toolDef.description}`
        };
      }

      return registrationResult;
    } catch (error) {
      this.logger.error(`[STEVE] Auto tool creation failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }
  // ═════════════════════════════════════════════════════════════════════
  // AGENTIC LOOP — Heartbeat, Task Queue, Autonomous Execution
  // ═════════════════════════════════════════════════════════════════════

  /**
   * Start Steve's autonomous heartbeat.
   * Default: every 10 minutes. Steve wakes up, finds work, does it.
   */
  startHeartbeat(intervalMs = 10 * 60 * 1000) {
    if (this._heartbeatInterval) return; // already running
    this.logger.info(`[STEVE] 💓 Heartbeat started (every ${Math.round(intervalMs / 60000)}min). I'll find your problems.`);
    // First tick after 2 min warmup (let systems finish loading)
    setTimeout(() => this._tick(), 2 * 60 * 1000);
    this._heartbeatInterval = setInterval(() => this._tick(), intervalMs);
  }

  stopHeartbeat() {
    if (this._heartbeatInterval) {
      clearInterval(this._heartbeatInterval);
      this._heartbeatInterval = null;
      this.logger.info('[STEVE] 💤 Heartbeat stopped.');
    }
  }

  /**
   * Main tick — runs on each heartbeat.
   */
  async _tick() {
    this._lastTickAt = Date.now();
    this._tickCount++;

    if (this._isWorking) {
      this.logger.info('[STEVE] ⏳ Still working on previous task, skipping tick.');
      return;
    }

    // If queue has work, do it
    if (this._taskQueue.length > 0) {
      const task = this._taskQueue.shift();
      this._saveQueue();
      await this._executeAutonomousTask(task);
      return;
    }

    // Queue empty — check GoalEngine first, fall back to curiosity
    if (this._tickCount % 2 === 0) {
      const goalInjected = await this._checkGoalEngine();
      if (goalInjected) {
        // Goal was injected — next tick will execute it
        const task = this._taskQueue.shift();
        if (task) {
          this._saveQueue();
          await this._executeAutonomousTask(task);
        }
      } else {
        this.logger.info('[STEVE] 🔍 No goals pending. Generating curiosity task...');
        await this._generateCuriosityTask();
      }
    } else {
      this.logger.info('[STEVE] 😒 Queue empty. Taking a reluctant break.');
    }
  }

  /**
   * Pull the highest-priority pending goal from GoalEngine and convert it
   * to a Steve task. Returns true if a goal was found and queued.
   */
  async _checkGoalEngine() {
    const ge = this.goalEngine || (global.SOMA ? global.SOMA.goalPlanner : null);
    if (!ge?.getActiveGoals) return false;

    try {
      const gr = ge.getActiveGoals({});
      const pending = (gr?.goals || [])
        .filter(g => g.status === 'active' || g.status === 'pending')
        .filter(g => g.category !== 'engineering' && g.metadata?.goalKind !== 'code_change' && g.metadata?.requiresCodeChange !== true && g.metadata?.steveTaskId == null)
        .sort((a, b) => (b.priority || 0) - (a.priority || 0))
        .slice(0, 1);

      if (pending.length === 0) return false;

      const goal = pending[0];
      this.addTask({
        description: `Execute SOMA goal: "${goal.title}" — ${goal.description || goal.title}. Think through the best approach and take action within your capabilities.`,
        source: 'goal_engine',
        goalId: goal.id,
        priority: Math.min(9, Math.round((goal.priority || 0.5) * 10))
      });

      this.logger.info(`[STEVE] 🎯 Goal Engine → task: "${goal.title}" (priority ${goal.priority})`);
      return true;
    } catch (e) {
      this.logger.warn(`[STEVE] Goal Engine check failed: ${e.message}`);
      return false;
    }
  }

  /**
   * Add a task to Steve's queue. Deduplicates by description prefix.
   */
  addTask(task) {
    const desc = (task.description || '').substring(0, 80);
    // Deduplicate — don't add if similar task already queued
    const alreadyQueued = this._taskQueue.some(t =>
      t.description.substring(0, 60) === desc.substring(0, 60)
    );
    if (alreadyQueued) return;

    const entry = {
      id: `steve-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      description: task.description,
      source: task.source || 'unknown',
      goalId: task.goalId || null,
      targetPaths: task.targetPaths || task.scope || [],
      priority: task.priority || 5,
      addedAt: Date.now()
    };

    this._taskQueue.push(entry);
    // Sort by priority descending (highest first)
    this._taskQueue.sort((a, b) => b.priority - a.priority);
    // Cap queue at 20 tasks — Steve can't do everything
    if (this._taskQueue.length > 20) this._taskQueue = this._taskQueue.slice(0, 20);

    this._saveQueue();
    this.logger.info(`[STEVE] 📥 Task queued (priority ${entry.priority}): "${desc}"`);
    return entry;
  }

  async _dispatchEngineeringTask(task, actions = []) {
    const planner = this.goalEngine || global.SOMA?.goalPlanner;
    if (!planner?.createGoal) return { status: 'blocked', error: 'Engineering goal planner unavailable' };
    const originalGoal = task.goalId ? planner.goals?.get(task.goalId) : null;
    if (originalGoal && (originalGoal.category === 'engineering' || originalGoal.metadata?.requiresCodeChange === true)) {
      return { status: 'delegated', goalId: originalGoal.id };
    }

    const existing = [...(planner.goals?.values?.() || [])].find(goal => {
      if (!['pending', 'active', 'delegated', 'proposed'].includes(goal.status)) return false;
      const origin = planner.workGovernor?.getProposal?.(goal.metadata?.missionProposalId)?.metadata || goal.metadata;
      return (Boolean(task.id) && origin?.steveTaskId === task.id) || origin?.steveTaskDescription === task.description;
    });
    if (existing) return { status: 'delegated', goalId: existing.id };

    const goalData = {
      title: `[Steve Repair] ${task.description.slice(0, 100)}`,
      description: `${task.description}\n\nLocate and read the actual implementation before diagnosing it. ` +
        'Reproduce the fault or measure a baseline, implement a bounded correction, and run executable verification. ' +
        'If the target or fault cannot be found, record that evidence and stop. Do not invent metrics, simulations, or components. ' +
        `Inspection receipts (observations, not proof of repair):\n${JSON.stringify(actions)}`,
      category: 'engineering',
      priority: Math.min(90, Math.max(50, (Number(task.priority) || 5) * 10)),
      source: 'steve_arbiter',
      successCriteria: [
        'The real target and reproducible fault or measured baseline are identified',
        'A bounded code change addresses the observed fault',
        'Executable verification passes after the change'
      ],
      verification: { requiresCodeChange: true, requiresExecutableProof: true, evidenceRequired: ['code_change', 'tests'] },
      metadata: {
        goalKind: 'code_change',
        steveTaskId: task.id,
        steveTaskDescription: task.description,
        targetPaths: task.targetPaths || [],
        parentGoalId: task.goalId || null,
        classification: { kind: 'code_change', initial_budget: 40, extension_budget: 20 }
      }
    };
    const receipt = planner.missionDirector?.admitGoalData
      ? await planner.missionDirector.admitGoalData(goalData, 'steve_arbiter')
      : await planner.createGoal(goalData, 'steve_arbiter');

    const goalId = receipt?.success === true ? receipt.goal?.id : receipt?.existingGoalId;
    if (receipt?.proposalOnly && receipt.proposalId) {
      return { status: 'queued', proposalId: receipt.proposalId, reason: receipt.selection?.reason || 'awaiting_mission_director_selection' };
    }
    if (!goalId) return { status: 'blocked', error: receipt?.error || receipt?.reason || 'Engineering goal was not admitted' };
    return { status: 'delegated', goalId };
  }

  _recordAutonomousOutcome(task, response, actions, outcome) {
    const success = outcome.status === 'observed';
    const observations = actions.filter(action => action.success === true)
      .map(action => `${action.cmd || action.file}: ${action.stdout || action.stderr || 'executed'}`).join('\n');
    const entry = {
      taskId: task.id, description: task.description, source: task.source,
      response: observations.slice(0, 1000), unverifiedAnalysis: response?.substring(0, 300), actions, ...outcome, success,
      recordedAt: Date.now(), ...(success ? { completedAt: Date.now() } : {})
    };
    this._taskHistory.unshift(entry);
    this._taskHistory = this._taskHistory.slice(0, 20);
    if (success) this._stats.tasksCompleted++;
    if (outcome.status === 'blocked' || outcome.status === 'failed') this._stats.tasksFailed++;
    if (this.learningPipeline) {
      this.learningPipeline.logInteraction({
        type: 'steve_autonomous', agent: 'SteveArbiter', input: task.description,
        output: entry.response, context: { source: task.source, actionsExecuted: actions.length, ...outcome }
      }).catch(() => {});
    }
    this.messageBroker.publish(success ? 'steve.task.complete' : `steve.task.${outcome.status}`, entry);
    this.logger.info(`[STEVE] Task ${outcome.status}: "${task.description.slice(0, 80)}"${outcome.goalId ? ` (goal ${outcome.goalId})` : ''}${outcome.error ? `: ${outcome.error}` : ''}`);
    return entry;
  }

  /**
   * Execute a task autonomously — Steve thinks, proposes, acts.
   */
  async _executeAutonomousTask(task) {
    this._isWorking = true;
    this._mood = 'architecting';
    this._currentTask = task.description.substring(0, 80);
    this._stats.autonomousRuns++;

    this.logger.info(`[STEVE] ⚙️  Working on: "${this._currentTask}" (src: ${task.source})`);

    try {
      // Repairs belong to the executor that reads, edits, tests, and verifies across turns.
      if (/\b(optimi[sz]e|refactor|fix|implement|patch|repair|load balancing)\b/i.test(task.description)) {
        const outcome = await this._dispatchEngineeringTask(task);
        return this._recordAutonomousOutcome(task, '', [], outcome);
      }
      // Autonomous tasks use local Ollama — no DeepSeek spend on housekeeping.
      // processChat() is reserved for user-facing chat (full cascade).
      const stevePrompt = `You are STEVE, SOMA's repository investigator.
Workspace: ${process.cwd()}
Only report facts supported by actual command output. You have not inspected this task yet.
Choose commands to locate and read the real source before diagnosing it. Never invent a module,
latency, percentage, simulation, or blame KEVIN without source evidence.

[AUTONOMOUS TASK — self-assigned]
Source: ${task.source} | Priority: ${task.priority}

Task: ${task.description}

List shell commands to investigate in the actions array. File changes are proposals until
they have been applied and verified. Do not claim that proposed actions already happened.

Return JSON: { "response": "Steve's analysis/commentary", "actions": ["shell cmd"], "updatedFiles": [] }
Return ONLY the JSON. No markdown wrapping.`;

      let parsedResult = { response: '', actions: [], updatedFiles: [] };
      try {
        const rawText = await this._callLocal(stevePrompt, { temperature: 0.4, maxTokens: 800 });
        const jsonMatch = rawText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          parsedResult = JSON.parse(jsonMatch[0]);
        } else {
          parsedResult.response = rawText.trim();
        }
      } catch (localErr) {
        throw new Error(`Autonomous inspection failed: ${localErr.message}`);
      }

      const result = parsedResult;

      // Infer declared file scope from autonomous task description
      const taskScope = inferScopeFromTask(task.description, task.targetPaths || task.scope || []);

      // Execute any shell actions Steve proposed (capped at 3, 30s timeout each, guarded by SteveRuntimeFloor)
      const actionResults = [];
      if (Array.isArray(result.actions) && result.actions.length > 0) {
        for (const cmd of result.actions.slice(0, 3)) {
          const floorCheck = checkCommandFloor(cmd, process.cwd());
          if (!floorCheck.allowed) {
            actionResults.push({ cmd, error: floorCheck.reason, blocked: true, success: false });
            this.logger.warn(`[STEVE] 🛑 Autonomous command blocked by runtime floor: ${cmd} — ${floorCheck.reason}`);
            continue;
          }

          try {
            const { stdout, stderr } = await execAsync(cmd, { cwd: process.cwd(), timeout: 30000 });
            actionResults.push({ cmd, stdout: stdout?.slice(0, 500), stderr: stderr?.slice(0, 200), success: true });
            this.logger.info(`[STEVE] ✅ Executed: ${cmd.substring(0, 60)}`);
          } catch (e) {
            actionResults.push({ cmd, error: e.message, success: false });
            this.logger.warn(`[STEVE] ❌ Command failed: ${cmd.substring(0, 60)} — ${e.message}`);
          }
        }
      }

      // Source changes use the governed executor, which can verify them across turns.
      const proposedTargets = [];
      if (Array.isArray(result.updatedFiles) && result.updatedFiles.length > 0) {
        for (const fileObj of result.updatedFiles) {
          if (!fileObj.path || typeof fileObj.content !== 'string') continue;
          const scopeCheck = checkWriteScope(fileObj.path, taskScope, process.cwd());
          if (!scopeCheck.allowed) {
            actionResults.push({ file: fileObj.path, error: scopeCheck.reason, blocked: true, success: false });
            this.logger.warn(`[STEVE] 🛑 Autonomous write blocked by scope leash: ${fileObj.path} — ${scopeCheck.reason}`);
            continue;
          }

          proposedTargets.push(fileObj.path);
        }
      }

      const observed = actionResults.some(action => action.success === true);
      const recommendsRepair = /\b(recommend|refactor|fix|implement|patch|repair|optimi[sz]|paralleliz|parallelis)/i.test(result.response || '');
      let outcome = { status: observed ? 'observed' : 'analysis_only' };
      if (actionResults.some(action => action.success === false)) {
        outcome = { status: 'failed', error: 'One or more actions failed or were blocked' };
      }
      // Inspection success does not discharge a discovered repair obligation.
      if ((observed && recommendsRepair) || proposedTargets.length > 0) {
        outcome = await this._dispatchEngineeringTask({
          ...task, targetPaths: [...new Set([...taskScope, ...proposedTargets])]
        }, actionResults);
      }
      const entry = this._recordAutonomousOutcome(task, result.response, actionResults, outcome);
      if (observed) {
        heartbeatWake.requestHeartbeatNow({
          reason: 'exec-event', source: 'SteveArbiter',
          details: { type: 'steve.task.result', ...entry }
        }).catch(() => {});
      }
      return entry;

    } catch (err) {
      this.logger.error(`[STEVE] ❌ Task failed: ${err.message}`);
      return this._recordAutonomousOutcome(task, '', [], { status: 'failed', error: err.message });
    } finally {
      this._isWorking = false;
      this._mood = 'idle';
      this._currentTask = null;
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // LOCAL BRAIN — Steve uses Ollama for all autonomous/background work.
  // Never hits DeepSeek for heartbeat tasks — that's reserved for user chat.
  // ─────────────────────────────────────────────────────────────────────

  /**
   * Call local Ollama directly. Fast, free, good enough for housekeeping.
   */
  async _callLocal(prompt, opts = {}) {
    const endpoint = process.env.OLLAMA_ENDPOINT || 'http://localhost:11434';
    const model    = process.env.OLLAMA_MODEL    || 'gemma3:4b';
    const temperature = opts.temperature ?? 0.5;
    const maxTokens   = opts.maxTokens   ?? 1024;

    const response = await fetch(`${endpoint}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt,
        stream: false,
        options: { temperature, num_predict: maxTokens }
      })
    });

    if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
    const data = await response.json();
    if (!data.response) throw new Error('Ollama returned empty response');
    return data.response;
  }

  /**
   * Generate a curiosity task when queue is empty.
   * Uses local Ollama — this should never cost an API call.
   */
  async _generateCuriosityTask() {
    try {
      const candidates = ['core/autonomy', 'server/services', 'arbiters'].flatMap(dir => {
        try {
          return fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true })
            .filter(entry => entry.isFile() && /\.(?:c?js|mjs)$/.test(entry.name))
            .map(entry => `${dir}/${entry.name}`);
        } catch { return []; }
      }).sort();
      if (!candidates.length) return;
      const offset = Number(this._tickCount || 0) % candidates.length;
      const targets = [...candidates.slice(offset), ...candidates.slice(0, offset)].slice(0, 8);
      const prompt = `You are STEVE, a grumpy but brilliant senior architect AI embedded in the SOMA system.
You have some free time. Pick ONE specific thing to investigate or improve.
Choose a targetPath from these real repository files, and include that exact path in the task.
Targets: ${JSON.stringify(targets)}
You have not inspected them yet. Do not invent a fault, measurement, simulation, or hardware system.

Return ONLY a JSON object (no markdown):
{
  "task": "one concrete thing to investigate or improve, described precisely in one sentence",
  "targetPath": "one exact path from Targets",
  "type": "code|architecture|performance|configuration",
  "reasoning": "one sentence on why this matters"
}

Good examples:
- "Review error handling in the MessageBroker publish path for uncaught promise rejections"
- "Check if the CuriosityEngine is actually queuing research topics or silently failing"
- "Look at GoalPlanner active goals and see if any are stuck or blocked"
- "Verify the ThoughtNetwork synthesis loop is running and producing output"`;

      const text = await this._callLocal(prompt, { temperature: 0.7, maxTokens: 300 });
      const jsonMatch = text.match(/\{[\s\S]*?\}/);
      if (!jsonMatch) return;

      const parsed = JSON.parse(jsonMatch[0]);
      if (typeof parsed.task === 'string' && targets.includes(parsed.targetPath) && parsed.task.includes(parsed.targetPath)) {
        this.addTask({
          description: parsed.task,
          source: `curiosity:${parsed.type || 'general'}`,
          priority: 4,
          targetPaths: [parsed.targetPath]
        });
        this.logger.info(`[STEVE] 💡 Curiosity task (local): "${parsed.task.substring(0, 60)}"`);
      }
    } catch (e) {
      this.logger.warn(`[STEVE] Curiosity generation failed: ${e.message}`);
    }
  }

  /**
   * Full status report — used by /api/soma/steve/status
   */
  getStatus() {
    return {
      online: true,
      status: this._isWorking ? 'working' : (this._taskQueue.length > 0 ? 'queued' : 'idle'),
      mood: this._mood,
      currentTask: this._currentTask,
      heartbeatActive: !!this._heartbeatInterval,
      lastTickAt: this._lastTickAt,
      queueLength: this._taskQueue.length,
      queue: this._taskQueue.slice(0, 5).map(t => ({
        id: t.id, description: t.description.substring(0, 80), source: t.source, priority: t.priority
      })),
      recentHistory: this._taskHistory.slice(0, 5),
      toolCount: this.toolRegistry?.listTools?.()?.length || 0,
      learningLinked: !!(this.learningPipeline),
      searchLinked: !!(this.orchestrator?.transmitters),
      stats: { ...this._stats }
    };
  }

  /**
   * Persist task queue to disk
   */
  _saveQueue() {
    try {
      if (!fs.existsSync(this._dataDir)) fs.mkdirSync(this._dataDir, { recursive: true });
      fs.writeFileSync(this._queuePath, JSON.stringify(this._taskQueue, null, 2), 'utf8');
    } catch { /* non-fatal */ }
  }

  /**
   * Load task queue from disk
   */
  _loadQueue() {
    try {
      if (fs.existsSync(this._queuePath)) {
        const raw = fs.readFileSync(this._queuePath, 'utf8');
        const loaded = JSON.parse(raw);
        // Only restore tasks added in the last 24h
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        this._taskQueue = loaded.filter(t => (t.addedAt || 0) > cutoff);
        if (this._taskQueue.length > 0) {
          this.logger.info(`[STEVE] 📂 Restored ${this._taskQueue.length} queued tasks from disk`);
        }
      }
    } catch { /* start fresh */ }
  }

  /**
   * Clean shutdown
   */
  destroy() {
    this.stopHeartbeat();
    this._saveQueue();
  }
}

module.exports = SteveArbiter;




