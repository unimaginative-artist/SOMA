import tradeLogger from './TradeLogger.js';
import { summarizePaperTrades } from './TradeEvidenceScope.js';

function formatSignedUsd(value) {
    const amount = Number(value || 0);
    return amount >= 0 ? `+$${amount.toFixed(2)}` : `-$${Math.abs(amount).toFixed(2)}`;
}

export function buildCentralPaperTradingReport({ logger = tradeLogger } = {}) {
    try {
        if (logger && !logger.db && typeof logger.initialize === 'function') {
            logger.initialize();
        }
    } catch { /* read-only or unavailable db */ }
    const allClosed = typeof logger?.getClosedTrades === 'function' ? logger.getClosedTrades(null) : [];
    const todayClosed = typeof logger?.getClosedTrades === 'function' ? logger.getClosedTrades(1) : [];
    const openTrades = typeof logger?.getOpenTrades === 'function' ? logger.getOpenTrades() : [];
    const auditedAll = summarizePaperTrades(allClosed);
    const auditedToday = summarizePaperTrades(todayClosed);
    const all = (auditedAll.totalTrades > 0 || allClosed.length === 0 || typeof logger?.getStats !== 'function')
        ? auditedAll
        : logger.getStats(null);
    const today = (auditedToday.totalTrades > 0 || todayClosed.length === 0 || typeof logger?.getStats !== 'function')
        ? auditedToday
        : logger.getStats(1);
    const recentTrades = [...allClosed].slice(-5).reverse();
    return {
        all,
        today,
        openTrades,
        recentTrades,
        runtime: { mode: 'paper' }
    };
}

export function formatCentralPaperTradingReply(report = {}) {
    const today = report.today || { totalTrades: 0, wins: 0, losses: 0, winRate: 0, totalPnl: 0 };
    const all = report.all || { totalTrades: 0, wins: 0, losses: 0, winRate: 0, totalPnl: 0, profitFactor: 0 };
    const openTrades = Array.isArray(report.openTrades) ? report.openTrades : [];
    const recentTrades = Array.isArray(report.recentTrades) ? report.recentTrades : [];
    const mode = report.runtime?.mode || 'paper';
    const todayCount = Number(today.totalTrades || 0);
    const allCount = Number(all.totalTrades || 0);
    const pf = Number.isFinite(Number(all.profitFactor)) ? Number(all.profitFactor).toFixed(2) : 'n/a';
    const lines = [
        `Today I closed ${todayCount} ${mode} trade${todayCount === 1 ? '' : 's'} (${formatSignedUsd(today.totalPnl)} realized PnL, ${Number(today.winRate || 0).toFixed(1)}% win rate, ${Number(today.wins || 0)}W/${Number(today.losses || 0)}L).`,
        `Central ${mode} ledger overall: ${allCount} closed ${mode} trade${allCount === 1 ? '' : 's'} (${formatSignedUsd(all.totalPnl)} net PnL, ${Number(all.winRate || 0).toFixed(1)}% win rate, profit factor ${pf}).`,
        `Open ${mode} positions: ${openTrades.length}. (BeeBot swarm paper status is tracked separately via \`!bee\`.)`
    ];
    const latest = recentTrades[0];
    if (latest?.symbol) {
        lines.push(`Latest close: ${latest.symbol} (${latest.side || 'n/a'}) ${formatSignedUsd(latest.pnl)}.`);
    }
    return lines.join('\n');
}

export function buildExecutionStoppedMessage({ symbol, reason = 'operator_requested', research = {} } = {}) {
    const normalizedSymbol = String(symbol || 'unknown').toUpperCase();
    const pruned = String(reason).startsWith('portfolio_pruner:');
    const candidateState = research.candidateAvailable
        ? 'A qualified candidate is available for reconciliation.'
        : `No candidate currently qualifies: ${research.blockedReason || 'research gates have not passed'}.`;
    return {
        title: pruned ? '✂️ Paper Engine Pruned · Research Active' : '🔴 Execution Stopped · Research Active',
        body: pruned
            ? `Paper execution on **${normalizedSymbol}** was automatically pruned using its recorded results (${String(reason).replace(/^portfolio_pruner:\s*/, '')}). It will remain quarantined from canary restarts while research continues. ${candidateState}`
            : `Paper execution stopped on **${normalizedSymbol}** (${reason}). Research remains active. ${candidateState}`,
        color: pruned ? 15844367 : 13632027
    };
}

export default buildExecutionStoppedMessage;
