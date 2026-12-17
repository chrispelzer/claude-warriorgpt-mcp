// OpenCode plugin: the delete guard for warriorgpt-delegate workers. OpenCode loads it because the runner points
// OPENCODE_CONFIG_DIR at delegate/opencode. Before every shell tool call it runs the command through decide() in
// delete-guard.mjs and throws to refuse a recursive delete outside the worktree, a drive-named target, or a Git Bash
// docker bind mount without MSYS_NO_PATHCONV=1. OpenCode hands the error message to the model, which can retry the
// allowed form. Each refusal is one JSON line in <state dir>/guard.jsonl.

import { guardToolCall } from '../../../lib/delete-guard.mjs';

export default {
    id: 'warriorgpt-delete-guard',
    async setup(ctx) {
        await ctx.tool.hook('execute.before', (event) => {
            const refusal = guardToolCall(event, process.env);
            if (refusal) throw new Error(refusal.message);
        });
    },
};
