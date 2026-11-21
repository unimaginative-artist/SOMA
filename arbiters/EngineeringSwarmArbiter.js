import { BaseArbiterV4, ArbiterRole, ArbiterCapability } from './BaseArbiter.js';
import messageBroker from '../core/MessageBroker.cjs';
import { SwarmEngine, SwarmTask } from './EngineeringSwarmRuntime.js';
import { CommandPolicyEngine } from '../core/CommandPolicyEngine.js';
import { validateSchema } from '../core/SchemaValidator.js';
import path from 'path';
import fs from 'fs/promises';
import crypto from 'crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveWithinRoot } from '../core/PathSafety.js';
import { SELF_MODIFICATION_INTERNAL } from '../core/SelfModificationProtocol.js';

import { VirtualShell } from './VirtualShell.js';

// Files the swarm must never autonomously modify — matches SelfModificationPipeline list
const IMMUTABLE_PATHS = [
    'server/routes/somaRoutes.js',
    'launcher_ULTRA.mjs',
    'start_production.bat',
    'clean_restart.bat',
    'core/SomaBootstrapV2.js',
    'core/SelfModificationPipeline.js',
    'server/loaders/',
    'config/',
    'ecosystem.config.cjs',
];

export const DebateSchema = {
    type: "object",
    properties: {
        architect: { type: "string" },
        maintainer: { type: "string" },
        security: { type: "string" },
        consensus: { type: "string" }
    },
    required: ["architect", "maintainer", "security", "consensus"]
};

export const PatchSchema = {
    type: "object",
    properties: {
        patch: {
            type: "object",
            properties: {
                files: {
                    type: "array",
                    items: {
                        type: "object",
                        properties: {
                            path: { type: "string" },
                            // full_rewrite mode: provide complete file content
                            content: { type: "string" },
                            // surgical mode: provide targeted old→new replacements (preferred for large files)
                            edits: {
                                type: "array",
                                items: {
                                    type: "object",
                                    properties: {
                                        old: { type: "string" },
                                        new: { type: "string" }
                                    },
                                    required: ["old", "new"]
                                }
                            }
                        },
                        required: ["path"]
                        // Note: either 'content' or 'edits' must be present — enforced at runtime by SwarmPatchTransaction
                    }
                }
            },
            required: ["files"]
        }
    },
    required: ["patch"]
};

/**
 * Governed engineering adapter and bounded planning/maintenance helpers.
 * Implementation and publication belong to SelfModificationPipeline's isolated
 * repair flow. The legacy in-place execution, fail-open approval and automatic
 * Git publication path has been removed. Command patterns are not containment.
 */
export class EngineeringSwarmArbiter extends BaseArbiterV4 {
  constructor(opts = {}) {
    super({
      ...opts,
      name: opts.name || 'EngineeringSwarmArbiter',
      role: ArbiterRole.ARCHITECT,
      capabilities: [
        ArbiterCapability.READ_FILES,
        ArbiterCapability.WRITE_FILES,
        ArbiterCapability.EXECUTE_CODE,
        ArbiterCapability.MODIFY_CODE,
        ArbiterCapability.SELF_HEALING,
        ArbiterCapability.SECURITY_AUDIT
      ]
    });
    this.tier = 'operational';

    this.quadBrain = opts.quadBrain || null;
    this.mnemonicArbiter = opts.mnemonicArbiter || null;
    this.rootPath = opts.rootPath || process.cwd();
    this.commandPolicy = new CommandPolicyEngine();
    this.optimizer = opts.swarmOptimizer || null;
    this.shell = new VirtualShell(this.rootPath);
    console.log(`[EngSwarm] VirtualShell initialized at: ${this.shell.cwd}`);
    this.runtime = new SwarmEngine({
        workspace: path.join(this.rootPath, '.soma', 'swarm_vault'),
        logger: this.auditLogger
    });

    // Cross-session failure context: filepath → { error, timestamp }
    // Prevents the "Meeseeks Loop" where the swarm repeats the same broken approach
    // across independent modifyCode() calls. Cleared on success, persists on final failure.
    this._persistentFailureLog = new Map();
  }

  setOptimizer(optimizer) {
    this.optimizer = optimizer;
  }

  async onInitialize() {
    await this.runtime.initialize();

    // Register with MessageBroker so goal assignments via sendMessage({to:'EngineeringSwarmArbiter'}) work
    try {
      messageBroker.registerArbiter('EngineeringSwarmArbiter', {
        instance: this,
        type: 'engineering',
        role: 'architect',
        capabilities: ['modify_code', 'self_healing', 'engineering']
      });
    } catch (e) {
      // Already registered or broker unavailable — non-fatal
    }

    this.auditLogger.info('🚀 Engineering Swarm (UPGRADED) Online', {
      mode: 'Verified Transactional Execution'
    });
  }

  /**
   * Handle direct messages from MessageBroker (sendMessage({to:'EngineeringSwarmArbiter'})).
   * Primary use: goal_assigned from GoalPlannerArbiter.
   */
  async handleMessage(envelope = {}) {
    const { type, payload } = envelope;

    if (type !== 'goal_assigned') {
      return { success: true, message: 'acknowledged' };
    }

    const { goalId, goal } = payload || {};
    if (!goalId || !goal) return { success: false, error: 'Invalid goal_assigned payload' };

    this.auditLogger.info(`[EngSwarm] ⚡ Goal assigned: "${goal.title}" (${goalId.slice(0, 8)})`);

    // Prioritize file path from metadata (Sovereign Assembly protocol)
    let filepath = goal.metadata?.filePath;

    // Fallback: Extract from description if metadata is missing
    if (!filepath) {
        const fileMatch = (goal.description || '').match(/[\w./\\-]+\.(js|cjs|mjs|ts|jsx|tsx|json|py)/i);
        if (fileMatch) filepath = fileMatch[0];
    }

    if (!filepath && this.quadBrain) {
      // Fix 1: Ask brain to infer the most relevant file for this goal
      try {
        const inference = await Promise.race([
          this.quadBrain.reason(
            `Given this engineering goal: "${goal.title}"\nDescription: "${goal.description || ''}"\n\nRespond with ONLY a single relative file path (e.g. arbiters/Foo.js) that is the most appropriate file to modify in order to implement this goal. If no code file is relevant, respond with the single word NONE.`,
            { quickResponse: true, preferredBrain: 'LOGOS' }
          ),
          new Promise(resolve => setTimeout(() => resolve(null), 8_000))
        ]);
        const raw = (inference?.text || '').trim().split('\n')[0].trim();
        if (raw && raw !== 'NONE') {
          const match = raw.match(/[\w./\\-]+\.(js|cjs|mjs|ts|jsx|tsx|json|py)/i);
          if (match) filepath = match[0];
        }
      } catch { /* fall through */ }
    }

    if (!filepath) {
      // Non-code goal — acknowledge but cannot execute via modifyCode
      this.auditLogger.warn(`[EngSwarm] Goal "${goal.title}" has no file target even after brain inference — skipping`);
      messageBroker.sendMessage({
        from: 'EngineeringSwarmArbiter', to: 'GoalPlannerArbiter',
        type: 'update_goal_progress',
        payload: { goalId, progress: 5, metadata: { note: 'No file target; routed to reasoning-only execution' } }
      }).catch(() => {});
      return { success: true, message: 'Goal acknowledged, no file target' };
    }

    // Run modifyCode in the background — do NOT block handleMessage
    (async () => {
      try {
        const result = await this.modifyCode(filepath, `${goal.title}: ${goal.description}`);
        if (result?.success) {
          messageBroker.sendMessage({
            from: 'EngineeringSwarmArbiter', to: 'GoalPlannerArbiter',
            type: 'update_goal_progress',
            payload: { goalId, progress: 100, metadata: { sessionId: result.sessionId, duration: result.duration } }
          }).catch(() => {});
          this.auditLogger.info(`[EngSwarm] ✅ Goal "${goal.title}" completed (${result.duration}s)`);
        } else {
          // Use swarm_goal_failed (not cancel_goal) so GoalPlannerArbiter can
          // apply retry escalation rather than just silently deferring the goal.
          messageBroker.sendMessage({
            from: 'EngineeringSwarmArbiter', to: 'GoalPlannerArbiter',
            type: 'swarm_goal_failed',
            payload: { goalId, reason: result?.error || 'unknown' }
          }).catch(() => {});
          this.auditLogger.warn(`[EngSwarm] ❌ Goal "${goal.title}" failed: ${result?.error}`);
        }
      } catch (err) {
        this.auditLogger.error(`[EngSwarm] Goal execution exception: ${err.message}`);
      }
    })();

    return { success: true, message: 'goal execution started', filepath };
  }

  /**
   * Main Entry Point for Autonomous Engineering
   * Orchestrates the research, plan, debate, and synthesis cycle.
   */
  async modifyCode(filepath, request, onProgress = null, options = {}) {
    const normPath = (filepath || '').replace(/\\/g, '/');
    const blocked = IMMUTABLE_PATHS.find(p => normPath.includes(p.replace(/\\/g, '/')));
    if (blocked) {
      this.auditLogger.warn(`[EngSwarm] 🚫 BLOCKED modifyCode on "${filepath}" — matches protected path "${blocked}"`);
      return { success: false, error: `Protected path: ${blocked} — only Owner can modify this file` };
    }

    // The isolated governance pipeline owns implementation and promotion.
    // A model, broker message or direct method caller cannot choose the old
    // in-place execution/publish path by omitting an option.
    if(options.protocolToken!==SELF_MODIFICATION_INTERNAL&&this.system?.selfModPipeline?.propose) {
      try {
        const result=await this.system.selfModPipeline.propose(filepath,request,'engineering_swarm_adapter');
        return {...result,success:result.state==='promoted'&&result.implemented===true,authoritative:true,
          ...(result.state==='deferred'?{deferred:true,error:result.reason||result.entry?.failureReason||'Governed change deferred'}:{})};
      } catch(error) {return {success:false,deferred:true,error:`Governed self-modification deferred: ${error.message}`};}
    }
    const authority=this.system?.commandBridgeSettings?.authority;
    if(authority?.selfModificationApprover==='max'&&authority.humanInLoopOverride!==true) {
      const shim=this.system?.maxApprovalShim;
      if(!shim?.requestApproval) return {success:false,deferred:true,error:'Authorization deferred: MAX approval service is unavailable'};
      try {
        const verdict=await shim.requestApproval({filepath,request});
        if(verdict?.approved!==true) return {success:false,deferred:verdict?.retryable!==false,rejected:verdict?.retryable===false||undefined,
          approval:verdict,error:`Authorization deferred: ${verdict?.reason||'No explicit MAX approval'}`};
      } catch(error) {return {success:false,deferred:true,error:`Authorization deferred: ${error.message}`};}
    } else {
      const gate=this.system?.ws?.approvalGate||this.system?.approvalGate;
      if(!gate?.request) return {success:false,deferred:true,error:'No approval gate is available; legacy modification is blocked'};
      try {
        const verdict=await gate.request({type:'code_modification',file:filepath,request:String(request||'').slice(0,300),timeoutMs:120000});
        if(verdict!==true&&verdict?.approved!==true) return {success:false,humanRejected:true,error:`Human approval denied: ${verdict?.reason||'No explicit approval'}`};
      } catch(error) {return {success:false,deferred:true,error:`Approval unavailable; modification blocked: ${error.message}`};}
    }
    // Syntax or an affirmative review is not permission to run generated code
    // with host credentials. The modern pipeline uses runIsolatedRepair; its
    // fallback here must never revive direct host mutation or Git publication.
    return {success:false,deferred:true,error:'Governed isolated self-modification pipeline required; legacy in-place implementation and publication are disabled'};

  }

  async runResearch(filepath, request) {
    this.auditLogger.info(`[Researcher] Analyzing ${filepath}...`);
    const fullPath = path.resolve(this.rootPath, filepath);
    const content = await fs.readFile(fullPath, 'utf8');

    let pastExperience = '';
    const mnemonic = this.mnemonicArbiter || this.quadBrain?.mnemonic;
    if (mnemonic && typeof mnemonic.recall === 'function') {
        try {
            const recalled = await Promise.race([
                mnemonic.recall(`Engineering Swarm ${filepath}`, { topK: 3 }),
                new Promise(r => setTimeout(() => r(null), 2000))
            ]);
            const hits = recalled?.results?.filter(r => r.content?.includes(filepath));
            if (hits?.length) {
                pastExperience = hits.map(r => `- ${r.content}`).join('\n');
                this.auditLogger.info(`[Researcher] Recalled ${hits.length} past experience(s) for ${filepath}`);
            }
        } catch { /* non-fatal */ }
    }

    return {
        timestamp: Date.now(),
        filepath,
        content,
        request,
        pastExperience
    };
  }

  async generatePlan(state, context) {
    const prompt = `[NORTH STAR]: ${state.northStar}
    [PREVIOUS ERROR]: ${state.lastError || "None - Initial Attempt"}
    
    You are the RALPH VERIFIER (Autonomous Stress-Tester).
    Context File: ${context.filepath}
    
    TASK: Generate a robust validation plan to prove the code patch is functionally correct and structurally safe.
    Instead of just checking syntax, write a command that executes an autonomous test.
    If you need to test logic, you can instruct the system to run a dynamically generated test script or use an existing test runner.
    
    Return ONLY a JSON array of commands to execute. Ensure they return exit code 0 on success, and >0 on failure.
    [{ "command": "node --check ${context.filepath} && npm test" }]`;

    const result = await this.quadBrain.reason(prompt, { brain: 'LOGOS' });
    const jsonMatch = result.text.match(/\[[\s\S]*\]/s);
    if (!jsonMatch) throw new Error(`Planner produced unparseable plan: ${result.text}`);
    
    try {
        const tasks = JSON.parse(jsonMatch[0]);
        tasks.forEach(t => {
            if (t.command) this.commandPolicy.validate(t.command);
        });
        return tasks;
    } catch (e) {
        throw new Error(`Failed to parse plan JSON: ${e.message}`);
    }
  }

  async runDebate(state, context) {
    this.auditLogger.info(`[Swarm] Running Structured Debate...`);
    const pastBlock = context.pastExperience
        ? `[PAST EXPERIENCE WITH THIS FILE]:\n${context.pastExperience}\n`
        : '';
    const prompt = `[NORTH STAR]: ${state.northStar}
    [PREVIOUS ERROR]: ${state.lastError || "None"}
    ${pastBlock}
    Debate this engineering change for FILE: ${context.filepath}

    Return ONLY JSON matching this schema:
    { "architect": "...", "maintainer": "...", "security": "...", "consensus": "..." }`;

    const result = await this.quadBrain.reason(prompt, { brain: 'AURORA' });
    const jsonMatch = result.text.match(/\{[\s\S]*\}/s);
    if (!jsonMatch) throw new Error(`Swarm produced unparseable debate: ${result.text}`);
    
    try {
        const parsed = JSON.parse(jsonMatch[0]);
        return validateSchema(DebateSchema, parsed);
    } catch (e) {
        throw new Error(`Failed to parse debate JSON: ${e.message}`);
    }
  }

  async runSynthesis(state, context, debate) {
    this.auditLogger.info(`[LeadDev] Synthesizing final patch...`);
    const prompt = `[NORTH STAR]: ${state.northStar}
    [CONSENSUS]: ${debate.consensus}
    [PREVIOUS ERROR]: ${state.lastError || "None"}

    Produce final code patch for ORIGINAL FILE: ${context.filepath}

    PATCH FORMAT RULES (AEGIS Protocol — read carefully):
    - If the file is large (>100 lines) or already exists: use SURGICAL edits.
      Surgical format: { "path": "...", "edits": [{ "old": "exact string", "new": "replacement" }] }
      Each "old" must be an EXACT verbatim substring of the current file. Copy it character-for-character.
      Make the "old" string unique enough (include 1-2 surrounding lines of context) to avoid ambiguity.
    - If the file is new or small (<100 lines): full rewrite is acceptable.
      Full rewrite format: { "path": "...", "content": "entire file content" }
    - NEVER use full_rewrite on large existing files. The AEGIS guard will block it if you delete routes or functions.
    - You may mix modes: different files in the same patch can use different formats.

    Return ONLY JSON:
    { "patch": { "files": [{ "path": "...", "edits": [{ "old": "...", "new": "..." }] }] } }`;

    const result = await this.quadBrain.reason(prompt, { brain: 'LOGOS' });
    const jsonMatch = result.text.match(/\{[\s\S]*\}/s);
    if (!jsonMatch) throw new Error(`Lead Dev produced unparseable patch: ${result.text}`);
    
    try {
        const parsed = JSON.parse(jsonMatch[0]);
        return validateSchema(PatchSchema, parsed);
    } catch (e) {
        throw new Error(`Failed to parse patch JSON: ${e.message}`);
    }
  }

  buildRequiredVerificationPlan(patch) {
    const tasks=(patch?.files||[]).filter(f=>/\.(?:js|mjs|cjs)$/i.test(f.path)).map(f=>{
      const target=resolveWithinRoot(this.rootPath,f.path,'Verification file');
      const relative=path.relative(this.rootPath,target).replaceAll('\\','/');
      return {command:`node --check ${JSON.stringify(relative)}`,kind:'syntax',file:relative,required:true};
    });
    return [...tasks,{command:'npm run soma:test',kind:'repository_smoke',required:true}];
  }

  async verifyPatch(patch, tasks) {
    // Maintenance helper only; generated patches never reach host execution
    // through modifyCode. Only this host-built plan is accepted, not LLM shell text.
    const required=this.buildRequiredVerificationPlan(patch),results=[];
    if(!Array.isArray(tasks)||required.some(t=>!tasks.some(x=>x.command===t.command))||tasks.some(t=>!required.some(x=>x.command===t.command)))
      return {passed:false,error:'Verification requires the complete host-built syntax/smoke plan; arbitrary commands are denied',results};
    const run=promisify(execFile);
    const env=Object.fromEntries(['SystemRoot','WINDIR','PATH','TEMP','TMP','HOME','USERPROFILE'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
    for(const task of required) {
      let args;
      if(task.kind==='syntax') args=['--check',resolveWithinRoot(this.rootPath,task.file,'Verification file')];
      else {
        const candidates=[process.env.npm_execpath,path.join(path.dirname(process.execPath),'node_modules','npm','bin','npm-cli.js'),'/usr/share/nodejs/npm/bin/npm-cli.js'].filter(Boolean);
        let cli=null;for(const candidate of candidates) {try {await fs.access(candidate);cli=candidate;break;}catch{}}
        if(!cli) return {passed:false,error:'npm CLI unavailable for required smoke verification',results};
        args=[cli,'run','soma:test'];
      }
      try {const r=await run(process.execPath,args,{cwd:this.rootPath,env,timeout:30000,windowsHide:true,maxBuffer:1024*1024});
        results.push({command:task.command,exitCode:0,stdout:String(r.stdout||'').slice(-2000)});
      } catch(error) {results.push({command:task.command,exitCode:Number.isInteger(error.code)?error.code:1});return {passed:false,error:'Required syntax/smoke verification failed',results};}
    }
    return {passed:true,results,mode:'process',networkIsolated:false};
  }

  /**
   * Out-of-Body Self-Surgery
   * Steps outside the current process to modify core files via external MAX.
   */
  async performSelfSurgery(filepath, request) {
    // No external maintenance-runner bypass of review, isolation or protected paths.
    return this.modifyCode(filepath, request);
  }

  async _logToExperienceLedger(data) {
    if (messageBroker && typeof messageBroker.publish === 'function') {
        await messageBroker.publish('swarm.experience', data);
    }
    const mnemonic = this.mnemonicArbiter || this.quadBrain?.mnemonic;
    if (mnemonic && typeof mnemonic.remember === 'function') {
        await mnemonic.remember(
            `Engineering Swarm: ${data.request} on ${data.filepath}. Result: ${data.success ? 'success' : 'failure'}`,
            { type: 'swarm_experience', ...data }
        );
    }

    // 🍭 PHYSICAL NUTRIENT GENERATION: Philosophy of the Fix
    if (data.success) {
        try {
            const nutrientId = `fix_${crypto.randomBytes(4).toString('hex')}`;
            const prompt = `
You are SOMA's Lead Architect. You just completed a successful engineering swarm modification.
TARGET FILE: ${data.filepath}
REQUEST: ${data.request}
CONSENSUS RATIONALE: ${data.consensus || "N/A"}

TASK: Synthesize a high-level "YumYum" nutrient (3-4 paragraphs) explaining the PHILOSOPHY behind this fix.
Do not just list code changes. Explain the architectural principle we reinforced, the technical debt we cleared, or the system resilience we improved.

Write this for the LOGOS library. Be precise, technical, and declarative.
`.trim();

            const result = await this.quadBrain.reason(prompt, { brain: 'LOGOS', temperature: 0.7 });
            const philosophy = result?.text || result;

            if (philosophy) {
                const filename = `philosophy_of_fix_${nutrientId}.md`;
                const header = [
                    '---',
                    'lobe: logos',
                    'type: philosophy_of_fix',
                    `target: ${data.filepath}`,
                    `timestamp: ${new Date().toISOString()}`,
                    '---',
                    '',
                    `# Philosophy of Fix: ${path.basename(data.filepath)}`,
                    ''
                ].join('\n');

                const yumyumPath = path.join(process.cwd(), 'knowledge', 'logos', 'yumyums', filename);
                await fs.writeFile(yumyumPath, header + philosophy + '\n');
                this.auditLogger.info(`[Swarm] 🍭 Nutrient generated: ${filename}`);
            }
        } catch (e) {
            this.auditLogger.warn(`[Swarm] ⚠️ Failed to generate nutrient: ${e.message}`);
        }
    }
  }
  async _getMaxApprovalShim() {
    if (this.system?.maxApprovalShim) return this.system.maxApprovalShim;
    const { MaxApprovalShim } = await import('./MaxApprovalShim.js');
    const shim = new MaxApprovalShim({ system: this.system, maxAgentBridge: this.system?.maxBridge, logger: this.auditLogger });
    await shim.initialize();
    if (this.system) this.system.maxApprovalShim = shim;
    return shim;
  }
}

export default EngineeringSwarmArbiter;
