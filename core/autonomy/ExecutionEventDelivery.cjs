async function handleExecutionEvents(runner, events) {
  if (!events.length) return { status: 'skipped', reason: 'no-execution-events', silent: true };

  const deliveries = [];
  for (const raw of events) {
    let event;
    try { event = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { /* Legacy prose is not execution evidence. */ }
    const actions = Array.isArray(event?.actions) ? event.actions : [];
    const succeeded = actions.filter(action => action.success === true);
    const verified = event?.type === 'steve.task.result' && event.status === 'verified' &&
      event.verification?.passed === true && succeeded.length > 0 &&
      !actions.some(action => action.success === false) && typeof event.description === 'string';

    if (!verified) {
      runner.logger.log(`[HeartbeatRunner] Background result kept internal (${event?.status || 'unverified-event'}${event?.goalId ? `; goal ${event.goalId}` : ''})`);
      continue;
    }

    // Render receipts directly. A model's earlier commentary is not a tool result.
    const evidence = succeeded.map(action => action.file
      ? `Updated: ${action.file}`
      : `Command: ${action.cmd}\n${String(action.stdout || action.stderr || '(no output)').slice(0, 600)}`);
    const text = `Verified background task: ${event.description}\n${evidence.join('\n')}`;
    if (runner.lastHeartbeatText === text && Date.now() - runner.lastHeartbeatSentAt < runner.dedupWindowMs) {
      runner.stats.duplicatesSuppressed++;
      continue;
    }
    const dispatch = await runner.dispatchNotification(text, { isExecEvent: true, reason: 'exec-event', taskId: event.taskId });
    runner.lastHeartbeatText = text;
    runner.lastHeartbeatSentAt = Date.now();
    runner.stats.alertsDelivered++;
    deliveries.push({ text, dispatch });
  }
  if (!deliveries.length) {
    runner.stats.suppressedOk++;
    return { status: 'ran', outcome: 'execution-recorded', silent: true };
  }
  return { status: 'ran', outcome: 'alert-delivered', ...deliveries[deliveries.length - 1], deliveries };
}

module.exports = { handleExecutionEvents };
