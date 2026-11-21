/**
 * core/tools/GitWorktreeTool.js
 * 
 * Git Worktree Isolation Manager for SOMA Autonomous Operations.
 * Ported and adapted from Anthropic Claude Code's EnterWorktree / ExitWorktree pattern.
 * Enables zero-pollution isolated branches for complex multi-file refactoring,
 * experimental self-modification, and risk-managed test execution.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export class GitWorktreeManager {
    constructor(rootDir = process.cwd()) {
        this.rootDir = rootDir;
        this.worktreesDir = path.join(this.rootDir, '.worktrees');
        this.activeWorktrees = new Map(); // worktreePath -> { branchName, createdAt, originalCwd }
    }

    async _ensureGitignore() {
        try {
            const gitignorePath = path.join(this.rootDir, '.gitignore');
            let content = '';
            try {
                content = await fs.readFile(gitignorePath, 'utf8');
            } catch {}
            if (!content.includes('.worktrees')) {
                await fs.appendFile(gitignorePath, '\n# SOMA Agent Git Worktrees\n.worktrees/\n', 'utf8');
            }
        } catch {}
    }

    /**
     * Create and enter an isolated git worktree branch.
     * @param {Object} options
     * @param {string} [options.name] - Distinctive worktree/branch slug
     * @param {string} [options.base] - Git ref to branch from (default: HEAD)
     */
    async enterWorktree({ name = '', base = 'HEAD' } = {}) {
        await this._ensureGitignore();
        await fs.mkdir(this.worktreesDir, { recursive: true });

        const cleanSlug = String(name || '').trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40)
            || `agent-${Date.now()}`;
        const branchName = `soma-wt-${cleanSlug}`;
        const worktreePath = path.join(this.worktreesDir, cleanSlug);

        // Check if path or branch already exists
        try {
            await fs.access(worktreePath);
            return {
                success: true,
                worktreePath,
                branchName,
                alreadyExists: true,
                message: `Reused existing worktree at ${worktreePath}`
            };
        } catch {}

        try {
            await execFileAsync('git', ['worktree', 'add', '-b', branchName, worktreePath, base], {
                cwd: this.rootDir,
                timeout: 30000,
                windowsHide: true
            });

            const entry = {
                branchName,
                worktreePath,
                createdAt: Date.now(),
                originalCwd: this.rootDir
            };
            this.activeWorktrees.set(worktreePath, entry);

            return {
                success: true,
                worktreePath,
                branchName,
                message: `Created isolated worktree at ${worktreePath} on branch ${branchName}`
            };
        } catch (err) {
            return {
                success: false,
                error: `Failed to create worktree: ${err.message}`
            };
        }
    }

    /**
     * Exit and clean up or retain a worktree.
     * @param {Object} options
     * @param {string} options.worktreePath - Path to worktree directory
     * @param {string} [options.branchName] - Branch associated with worktree
     * @param {'keep'|'remove'} [options.action='remove'] - Action to perform
     * @param {boolean} [options.discardChanges=false] - Force removal even if dirty
     * @param {boolean} [options.merge=false] - Merge worktree branch into current HEAD before removal
     */
    async exitWorktree({ worktreePath, branchName = '', action = 'remove', discardChanges = false, merge = false } = {}) {
        if (!worktreePath) return { success: false, error: 'worktreePath is required' };

        const resolvedPath = path.resolve(this.rootDir, worktreePath);
        const entry = this.activeWorktrees.get(resolvedPath);
        const targetBranch = branchName || entry?.branchName || '';

        if (action === 'keep') {
            return {
                success: true,
                action: 'kept',
                worktreePath: resolvedPath,
                branchName: targetBranch
            };
        }

        try {
            // Check status in worktree to verify if dirty
            if (!discardChanges) {
                try {
                    const statusRes = await execFileAsync('git', ['status', '--porcelain'], {
                        cwd: resolvedPath,
                        timeout: 10000,
                        windowsHide: true
                    });
                    if (statusRes.stdout.trim().length > 0) {
                        return {
                            success: false,
                            error: 'Worktree has uncommitted modifications. Set discardChanges: true to force removal, or commit changes.'
                        };
                    }
                } catch {}
            }

            // If merge requested and clean branch exists, merge into main
            if (merge && targetBranch) {
                await execFileAsync('git', ['merge', targetBranch], {
                    cwd: this.rootDir,
                    timeout: 30000,
                    windowsHide: true
                });
            }

            // Remove worktree via git
            await execFileAsync('git', ['worktree', 'remove', '--force', resolvedPath], {
                cwd: this.rootDir,
                timeout: 30000,
                windowsHide: true
            });

            // Delete temporary branch if requested
            if (targetBranch) {
                await execFileAsync('git', ['branch', '-D', targetBranch], {
                    cwd: this.rootDir,
                    timeout: 10000,
                    windowsHide: true
                }).catch(() => {});
            }

            this.activeWorktrees.delete(resolvedPath);

            return {
                success: true,
                action: 'removed',
                worktreePath: resolvedPath,
                branchName: targetBranch,
                merged: merge
            };
        } catch (err) {
            return {
                success: false,
                error: `Failed to remove worktree: ${err.message}`
            };
        }
    }

    /**
     * List all currently registered git worktrees in this repository.
     */
    async listWorktrees() {
        try {
            const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], {
                cwd: this.rootDir,
                timeout: 10000,
                windowsHide: true
            });
            const lines = stdout.split('\n');
            const worktrees = [];
            let current = {};
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) {
                    if (current.worktree) worktrees.push(current);
                    current = {};
                    continue;
                }
                if (trimmed.startsWith('worktree ')) current.worktree = trimmed.substring(9);
                else if (trimmed.startsWith('HEAD ')) current.head = trimmed.substring(5);
                else if (trimmed.startsWith('branch ')) current.branch = trimmed.substring(7);
            }
            if (current.worktree) worktrees.push(current);
            return { success: true, worktrees };
        } catch (err) {
            return { success: false, error: err.message, worktrees: [] };
        }
    }
}

export const gitWorktreeManager = new GitWorktreeManager();
