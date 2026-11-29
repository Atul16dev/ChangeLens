import React, { useState, useEffect, useCallback } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  CheckCircle2,
  Cloud,
  Cpu,
  Database,
  GitBranch,
  Globe,
  Mail,
  RefreshCw,
  Server,
  Shield,
  Sparkles,
  Trash2,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { getAdminTelemetry, runAdminCleanup } from '../../services/adminApi.js';
import {
  D3FlowchartFanOutEdges,
  D3FlowchartGatewayEdge,
  D3GrowthAreaChart,
  MongoStorageDonutChart,
  RadialQuotaGauge,
} from './TelemetryD3Charts.jsx';

const NODE_ICONS = {
  frontend: Globe,
  'express-api': Server,
  mongodb: Database,
  cloudinary: Cloud,
  github: GitBranch,
  gemini: Sparkles,
  smtp: Mail,
};

const STATUS_STYLES = {
  healthy: {
    label: 'Healthy',
    dot: 'bg-emerald-500',
    pulse: 'bg-emerald-400',
    badge:
      'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
    border:
      'border-emerald-500/40 hover:border-emerald-500/80 dark:border-emerald-500/35 dark:hover:border-emerald-400/80',
    selectedRing: 'ring-2 ring-emerald-500/40 border-emerald-500',
    bar: 'bg-emerald-500',
    edgeStroke: '#10b981',
    glow: 'shadow-emerald-500/10',
  },
  warning: {
    label: 'Warning',
    dot: 'bg-amber-500',
    pulse: 'bg-amber-400',
    badge:
      'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/35',
    border:
      'border-amber-500/50 hover:border-amber-500 dark:border-amber-500/45 dark:hover:border-amber-400',
    selectedRing: 'ring-2 ring-amber-500/40 border-amber-500',
    bar: 'bg-amber-500',
    edgeStroke: '#f59e0b',
    glow: 'shadow-amber-500/15',
  },
  critical: {
    label: 'Critical',
    dot: 'bg-rose-500',
    pulse: 'bg-rose-400',
    badge:
      'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/40',
    border:
      'border-rose-500/60 hover:border-rose-500 dark:border-rose-500/55 dark:hover:border-rose-400',
    selectedRing: 'ring-2 ring-rose-500/50 border-rose-500',
    bar: 'bg-rose-500',
    edgeStroke: '#f43f5e',
    glow: 'shadow-rose-500/20',
  },
  unconfigured: {
    label: 'Fallback',
    dot: 'bg-slate-400',
    pulse: 'bg-slate-400',
    badge:
      'bg-slate-500/10 text-slate-600 dark:text-slate-400 border-slate-400/30',
    border:
      'border-slate-300 hover:border-slate-400 dark:border-slate-700 dark:hover:border-slate-500',
    selectedRing: 'ring-2 ring-indigo-500/40 border-indigo-500',
    bar: 'bg-slate-400',
    edgeStroke: '#64748b',
    glow: 'shadow-slate-500/5',
  },
};

function getStyleForStatus(status) {
  return STATUS_STYLES[status] || STATUS_STYLES.unconfigured;
}

function FlowchartNodeCard({ node, isSelected, onSelect, compact = false }) {
  const Icon = NODE_ICONS[node.id] || Cpu;
  const st = getStyleForStatus(node.status);
  const clampedWidth = Math.min(100, Math.max(node.configured ? 4 : 0, node.usagePercent || 0));

  return (
    <button
      type="button"
      onClick={() => onSelect(node.id)}
      className={`w-full text-left rounded-2xl border bg-white/95 dark:bg-slate-900/90 backdrop-blur-md transition-all duration-200 shadow-sm ${
        compact ? 'p-3' : 'p-3.5'
      } ${st.glow} ${isSelected ? st.selectedRing : st.border}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700/80 flex items-center justify-center shrink-0">
            <Icon className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
              {node.label}
            </div>
            <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
              {node.category}
            </div>
          </div>
        </div>

        <span
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border shrink-0 ${st.badge}`}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full ${st.dot} ${
              node.status === 'critical' ? 'animate-ping' : ''
            }`}
          />
          <span>
            {node.status === 'unconfigured' ? 'Optional' : `${node.usagePercent ?? 0}%`}
          </span>
        </span>
      </div>

      <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px]">
        <span className="font-semibold text-slate-700 dark:text-slate-200 truncate">
          {node.primaryMetric}
        </span>
        <span className="text-[10px] text-slate-500 dark:text-slate-400 shrink-0">
          {node.limitLabel}
        </span>
      </div>

      {/* Quota Progress Bar */}
      <div className="mt-2 w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-500 ${st.bar}`}
          style={{ width: `${clampedWidth}%` }}
        />
      </div>
    </button>
  );
}

function formatCollectionLabel(key) {
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export function SystemTelemetryFlowchart({ showNotification }) {
  const [telemetry, setTelemetry] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState('mongodb');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [cleanupTarget, setCleanupTarget] = useState('');
  const [lastCleanup, setLastCleanup] = useState(null);

  const loadTelemetry = useCallback(
    async (forceRefresh = false) => {
      try {
        if (forceRefresh) {
          setRefreshing(true);
        }
        const res = await getAdminTelemetry({ refresh: forceRefresh });
        setTelemetry(res.data || null);
      } catch (err) {
        if (showNotification) {
          showNotification(err.message || 'Failed to load live system telemetry', 'error');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [showNotification]
  );

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (active) loadTelemetry(false);
    });
    return () => {
      active = false;
    };
  }, [loadTelemetry]);

  useEffect(() => {
    if (!autoRefresh) return undefined;
    const timer = setInterval(() => {
      loadTelemetry(true);
    }, 30000);
    return () => clearInterval(timer);
  }, [autoRefresh, loadTelemetry]);

  if (loading && !telemetry) {
    return (
      <div className="bg-white dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-10 flex flex-col items-center justify-center gap-3 backdrop-blur-xl">
        <RefreshCw className="w-6 h-6 text-indigo-500 animate-spin" />
        <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
          Collecting real-time database &amp; API quota telemetry...
        </p>
      </div>
    );
  }

  const nodes = telemetry?.nodes || [];
  const nodeMap = Object.fromEntries(nodes.map((n) => [n.id, n]));
  const frontendNode = nodeMap.frontend;
  const apiNode = nodeMap['express-api'];
  const downstreamNodes = ['mongodb', 'cloudinary', 'github', 'gemini', 'smtp']
    .map((id) => nodeMap[id])
    .filter(Boolean);

  const selectedNode = nodeMap[selectedNodeId] || nodeMap.mongodb || nodes[0];
  const selectedStyle = getStyleForStatus(selectedNode?.status);
  const overallStyle = getStyleForStatus(telemetry?.overallStatus || 'healthy');
  const growthDays = telemetry?.growthTrend?.days || [];
  const growthTotals = telemetry?.growthTrend?.totals || { newUsers: 0, newAnalyses: 0 };
  const repoCacheStats = telemetry?.maintenance?.repoCache || { dirCount: 0, totalMB: 0 };

  const handleCleanup = async (targets, key) => {
    try {
      setCleanupTarget(key);
      const res = await runAdminCleanup({ targets });
      const data = res.data || {};
      setLastCleanup(data);
      if (showNotification) {
        showNotification(
          `Cleanup done: ${data.expiredOtpsRemoved || 0} OTPs, ${data.expiredSessionsRemoved || 0} sessions, ${data.repoCacheFreedMB || 0} MB cache freed.`,
          'success'
        );
      }
      await loadTelemetry(true);
    } catch (err) {
      if (showNotification) {
        showNotification(err.message || 'Cleanup action failed', 'error');
      }
    } finally {
      setCleanupTarget('');
    }
  };

  // Vertical Y anchors (0-500 viewBox) matching the 5 right-side service boxes evenly
  const downstreamY = [50, 150, 250, 350, 450];

  return (
    <div className="space-y-4">
      {/* Top Status & Controls Bar */}
      <div className="bg-white dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-4 sm:p-5 shadow-sm backdrop-blur-xl space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Activity className="w-4 h-4 text-indigo-500" />
              <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                Live System Architecture &amp; Quota Flowchart
              </h3>
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${overallStyle.badge}`}
              >
                <span className={`w-2 h-2 rounded-full ${overallStyle.dot}`} />
                <span>Overall: {overallStyle.label}</span>
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Click any node to inspect database storage, API rate limits, and tier-upgrade readiness.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setAutoRefresh((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition ${
                autoRefresh
                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700'
              }`}
            >
              <Zap className="w-3.5 h-3.5" />
              <span>Auto 30s: {autoRefresh ? 'ON' : 'OFF'}</span>
            </button>

            <button
              type="button"
              onClick={() => loadTelemetry(true)}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold bg-indigo-600 hover:bg-indigo-500 text-white shadow-sm shadow-indigo-600/20 disabled:opacity-60 transition"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span>{refreshing ? 'Refreshing...' : 'Refresh Live'}</span>
            </button>
          </div>
        </div>

        {/* Color Threshold Legend */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-100 dark:border-slate-800 text-[11px]">
          <div className="flex flex-wrap items-center gap-3 sm:gap-4">
            <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-300">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" />
              Green (&lt;70% use)
            </span>
            <span className="inline-flex items-center gap-1.5 font-semibold text-amber-700 dark:text-amber-300">
              <span className="w-2.5 h-2.5 rounded-full bg-amber-500" />
              Yellow (70–85% warning)
            </span>
            <span className="inline-flex items-center gap-1.5 font-semibold text-rose-700 dark:text-rose-300">
              <span className="w-2.5 h-2.5 rounded-full bg-rose-500" />
              Red (&gt;85% critical)
            </span>
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-500 dark:text-slate-400">
              <span className="w-2.5 h-2.5 rounded-full bg-slate-400" />
              Optional / Fallback
            </span>
          </div>

          {telemetry?.generatedAt && (
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Updated {new Date(telemetry.generatedAt).toLocaleTimeString()}
              {telemetry.cacheHit ? ' (cached)' : ' (live)'}
            </span>
          )}
        </div>

        {/* Smart Upgrade Readiness Alerts */}
        {telemetry?.alerts?.length > 0 ? (
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-xs font-bold text-amber-800 dark:text-amber-300">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>Smart Upgrade Readiness Alerts ({telemetry.alerts.length})</span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {telemetry.alerts.map((alert) => {
                const isCritical = alert.status === 'critical';
                return (
                  <button
                    key={alert.nodeId}
                    type="button"
                    onClick={() => setSelectedNodeId(alert.nodeId)}
                    className={`text-left rounded-xl border p-3 transition ${
                      isCritical
                        ? 'border-rose-500/45 bg-rose-500/10 hover:border-rose-500'
                        : 'border-amber-500/40 bg-amber-500/10 hover:border-amber-500'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-xs font-extrabold ${
                          isCritical
                            ? 'text-rose-700 dark:text-rose-300'
                            : 'text-amber-800 dark:text-amber-300'
                        }`}
                      >
                        {alert.title || alert.label}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          isCritical
                            ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35'
                            : 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/35'
                        }`}
                      >
                        {alert.usagePercent}% • Next: {alert.upgradeTarget}
                      </span>
                    </div>
                    <p
                      className={`text-[11px] mt-1 ${
                        isCritical
                          ? 'text-rose-900 dark:text-rose-200/90'
                          : 'text-amber-900 dark:text-amber-200/90'
                      }`}
                    >
                      {alert.message}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>
                Upgrade Readiness: All connected databases &amp; APIs are below 70% capacity — no tier shift needed yet.
              </span>
            </div>
            <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-600/80 dark:text-emerald-400/80 shrink-0">
              Auto-Alert @ 70% / 85% &bull; Email &gt;90%
            </span>
          </div>
        )}

        {/* Interactive Desktop Architecture Flowchart (Frontend -> Express API -> 5 Services) */}
        <div className="hidden lg:block rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-5 overflow-x-auto">
          <div className="min-w-[820px] grid grid-cols-[220px_90px_240px_110px_1fr] items-center gap-0">
            {/* Column 1: Frontend */}
            <div className="flex flex-col justify-center">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-2 text-center">
                1. Client Layer
              </div>
              {frontendNode && (
                <FlowchartNodeCard
                  node={frontendNode}
                  isSelected={selectedNodeId === frontendNode.id}
                  onSelect={setSelectedNodeId}
                />
              )}
            </div>

            {/* Connector 1: Frontend -> Express API (D3 Animated) */}
            <div className="flex flex-col items-center justify-center px-1">
              <D3FlowchartGatewayEdge
                status={apiNode?.status}
                active={selectedNodeId === 'frontend' || selectedNodeId === 'express-api'}
              />
              <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400 -mt-2">
                REST / Cookie
              </span>
            </div>

            {/* Column 2: Express API Hub */}
            <div className="flex flex-col justify-center">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-2 text-center">
                2. API Gateway
              </div>
              {apiNode && (
                <FlowchartNodeCard
                  node={apiNode}
                  isSelected={selectedNodeId === apiNode.id}
                  onSelect={setSelectedNodeId}
                />
              )}
            </div>

            {/* Connector 2: Express API -> 5 Downstream Services (D3 LinkHorizontal + Packet Flow) */}
            <div className="h-[520px] flex items-center">
              <D3FlowchartFanOutEdges
                downstreamNodes={downstreamNodes}
                selectedNodeId={selectedNodeId}
                yAnchors={downstreamY}
              />
            </div>

            {/* Column 3: Databases & External Services */}
            <div className="space-y-3">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 text-center">
                3. Databases &amp; External APIs
              </div>
              {downstreamNodes.map((dn) => (
                <FlowchartNodeCard
                  key={dn.id}
                  node={dn}
                  compact
                  isSelected={selectedNodeId === dn.id}
                  onSelect={setSelectedNodeId}
                />
              ))}
            </div>
          </div>
        </div>

        {/* Responsive Mobile & Tablet Flowchart (< lg) */}
        <div className="lg:hidden space-y-3 rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-3 sm:p-4">
          {frontendNode && (
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                1. Client Layer
              </div>
              <FlowchartNodeCard
                node={frontendNode}
                isSelected={selectedNodeId === frontendNode.id}
                onSelect={setSelectedNodeId}
              />
            </div>
          )}

          <div className="flex items-center justify-center gap-1.5 text-slate-400 py-0.5">
            <ArrowDown className="w-4 h-4 text-emerald-500" />
            <span className="text-[10px] font-semibold">HTTPS / Session</span>
          </div>

          {apiNode && (
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                2. Core Server
              </div>
              <FlowchartNodeCard
                node={apiNode}
                isSelected={selectedNodeId === apiNode.id}
                onSelect={setSelectedNodeId}
              />
            </div>
          )}

          <div className="flex items-center justify-center gap-1.5 text-slate-400 py-0.5">
            <ArrowDown className="w-4 h-4 text-indigo-500" />
            <span className="text-[10px] font-semibold">Connected Databases &amp; APIs</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {downstreamNodes.map((dn) => (
              <FlowchartNodeCard
                key={dn.id}
                node={dn}
                compact
                isSelected={selectedNodeId === dn.id}
                onSelect={setSelectedNodeId}
              />
            ))}
          </div>
        </div>
      </div>

      {/* Storage & API Quota Progress Bars */}
      {telemetry?.quotas?.length > 0 && (
        <div className="bg-white dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-4 sm:p-5 shadow-sm backdrop-blur-xl space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
            <div>
              <h4 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Database className="w-4 h-4 text-indigo-500" />
                <span>Storage &amp; API Quota Progress Bars</span>
              </h4>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Single-pane usage percentages across databases, media CDN, and external APIs — no separate provider logins needed.
              </p>
            </div>
            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
              {telemetry.quotas.length} monitored services
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {telemetry.quotas.map((q) => {
              const Icon = NODE_ICONS[q.id] || Cpu;
              const st = getStyleForStatus(q.status);
              const barWidth = Math.min(100, Math.max(q.configured ? 3 : 0, q.usagePercent || 0));
              const isSelected = selectedNodeId === q.id;
              return (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => setSelectedNodeId(q.id)}
                  className={`text-left rounded-xl border p-3.5 bg-slate-50/70 dark:bg-slate-950/60 transition ${
                    isSelected ? st.selectedRing : st.border
                  }`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <Icon className="w-4 h-4 text-indigo-500 shrink-0" />
                          <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                            {q.formattedSummary}
                          </span>
                        </div>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold border shrink-0 ${st.badge}`}
                        >
                          {q.status === 'unconfigured' ? 'Optional' : st.label}
                        </span>
                      </div>

                      <div className="w-full h-2 rounded-full bg-slate-200/80 dark:bg-slate-800 overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-500 ${st.bar}`}
                          style={{ width: `${barWidth}%` }}
                        />
                      </div>

                      <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500 dark:text-slate-400">
                        <span className="truncate">{q.limitLabel}</span>
                        <span className="font-semibold text-slate-600 dark:text-slate-300 shrink-0">
                          Next tier: {q.upgradeTarget}
                        </span>
                      </div>
                    </div>

                    <RadialQuotaGauge
                      percent={q.usagePercent}
                      status={q.status}
                      configured={q.configured}
                      size={48}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Daily Growth Trend (7-Day Chart) & 1-Click Cleanup Controls (Super Admin Only) */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {/* Daily Growth Trend (7-Day Chart) */}
        <div className="bg-white dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-4 sm:p-5 shadow-sm backdrop-blur-xl space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <TrendingUp className="w-4 h-4 text-emerald-500" />
                <span>Daily Growth Trend (7-Day Chart)</span>
              </h4>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                New developer signups &amp; blast-radius analyses over the past 7 days.
              </p>
            </div>
            <div className="flex items-center gap-1.5 text-[11px] font-bold">
              <span className="px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                +{growthTotals.newUsers} Users
              </span>
              <span className="px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border border-indigo-500/25">
                +{growthTotals.newAnalyses} Analyses
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200/70 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-3 sm:p-4">
            <D3GrowthAreaChart days={growthDays} />
          </div>
        </div>

        {/* 1-Click Cleanup Controls (Super Admin Only) */}
        <div className="bg-white dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-4 sm:p-5 shadow-sm backdrop-blur-xl flex flex-col justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Shield className="w-4 h-4 text-rose-500" />
                <span>1-Click Cleanup Controls</span>
              </h4>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                Super Admin Only
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Purge expired OTP challenges, stale Mongo sessions, or cloned temp repositories cleanly from the dashboard.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2.5 text-xs">
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200/70 dark:border-slate-800">
              <div className="text-[10px] font-bold uppercase text-slate-500">Repo Cache</div>
              <div className="text-sm font-extrabold text-slate-900 dark:text-white mt-0.5">
                {repoCacheStats.dirCount} dirs &bull; {repoCacheStats.totalMB} MB
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">.changelens-cache/repos</div>
            </div>
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200/70 dark:border-slate-800">
              <div className="text-[10px] font-bold uppercase text-slate-500">Last Cleanup</div>
              <div className="text-xs font-bold text-slate-900 dark:text-white mt-1 truncate">
                {lastCleanup
                  ? `${lastCleanup.expiredOtpsRemoved} OTPs · ${lastCleanup.expiredSessionsRemoved} Sess · ${lastCleanup.repoCacheFreedMB} MB`
                  : 'Ready to run'}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">Safe non-destructive sweep</div>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => handleCleanup(['expiredOtps', 'expiredSessions'], 'auth')}
              disabled={Boolean(cleanupTarget)}
              className="flex-1 min-w-[160px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 disabled:opacity-60 transition"
            >
              <Trash2 className="w-3.5 h-3.5 text-amber-500 shrink-0" />
              <span>{cleanupTarget === 'auth' ? 'Purging...' : 'Purge OTPs & Sessions'}</span>
            </button>

            <button
              type="button"
              onClick={() => handleCleanup(['repoCache'], 'cache')}
              disabled={Boolean(cleanupTarget)}
              className="flex-1 min-w-[160px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 disabled:opacity-60 transition"
            >
              <Trash2 className="w-3.5 h-3.5 text-cyan-500 shrink-0" />
              <span>{cleanupTarget === 'cache' ? 'Clearing...' : 'Clear .changelens-cache'}</span>
            </button>

            <button
              type="button"
              onClick={() => handleCleanup(['all'], 'all')}
              disabled={Boolean(cleanupTarget)}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-bold bg-rose-600 hover:bg-rose-500 text-white shadow-sm shadow-rose-600/20 disabled:opacity-60 transition"
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span>{cleanupTarget === 'all' ? 'Running Full Cleanup...' : 'Run 1-Click Full Hygiene Cleanup'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Selected Node Detailed Inspector */}
      {selectedNode && (
        <div className="bg-white dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-4 sm:p-5 shadow-sm backdrop-blur-xl space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
            <div className="flex items-center gap-2.5">
              {(() => {
                const SelectedIcon = NODE_ICONS[selectedNode.id] || Cpu;
                return (
                  <div className="w-9 h-9 rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
                    <SelectedIcon className="w-4 h-4" />
                  </div>
                );
              })()}
              <div>
                <h4 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <span>{selectedNode.label}</span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${selectedStyle.badge}`}
                  >
                    {selectedStyle.label} ({selectedNode.usagePercent ?? 0}%)
                  </span>
                </h4>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {selectedNode.category} • {selectedNode.primaryMetric}
                </p>
              </div>
            </div>

            <div className="text-xs font-semibold text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
              <ArrowRight className="w-3.5 h-3.5 text-indigo-500" />
              <span>{selectedNode.limitLabel}</span>
            </div>
          </div>

          {/* Service Specific Metrics Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {selectedNode.id === 'mongodb' && (
              <>
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200/70 dark:border-slate-800">
                  <div className="text-[10px] text-slate-500 uppercase font-bold">Mode</div>
                  <div className="text-xs font-bold text-slate-900 dark:text-white mt-0.5">
                    {selectedNode.connected ? 'MongoDB Atlas' : 'In-Memory Fallback'}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200/70 dark:border-slate-800">
                  <div className="text-[10px] text-slate-500 uppercase font-bold">Storage Used</div>
                  <div className="text-xs font-bold text-slate-900 dark:text-white mt-0.5">
                    {selectedNode.details?.totalUsedMB ?? 0} / {selectedNode.details?.quotaMB ?? 512} MB
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200/70 dark:border-slate-800">
                  <div className="text-[10px] text-slate-500 uppercase font-bold">Data / Index</div>
                  <div className="text-xs font-bold text-slate-900 dark:text-white mt-0.5">
                    {selectedNode.details?.dataSizeMB ?? 0} MB / {selectedNode.details?.indexSizeMB ?? 0} MB
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200/70 dark:border-slate-800">
                  <div className="text-[10px] text-slate-500 uppercase font-bold">Collections</div>
                  <div className="text-xs font-bold text-slate-900 dark:text-white mt-0.5">
                    {selectedNode.details?.collectionsCount ?? 0} active
                  </div>
                </div>
              </>
            )}

            {selectedNode.id !== 'mongodb' &&
              Object.entries(selectedNode.details || {})
                .filter(([, val]) => typeof val !== 'object' || Array.isArray(val))
                .slice(0, 4)
                .map(([key, val]) => (
                  <div
                    key={key}
                    className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200/70 dark:border-slate-800"
                  >
                    <div className="text-[10px] text-slate-500 uppercase font-bold truncate">
                      {key.replace(/([A-Z])/g, ' $1')}
                    </div>
                    <div className="text-xs font-bold text-slate-900 dark:text-white mt-0.5 truncate">
                      {Array.isArray(val) ? `${val.length} configured` : String(val ?? '—')}
                    </div>
                  </div>
                ))}
          </div>

          {/* MongoDB Storage Donut Breakdown (D3 Pie/Arc) & Collection Counts */}
          {selectedNode.id === 'mongodb' && (
            <MongoStorageDonutChart
              dataSizeMB={selectedNode.details?.dataSizeMB ?? 0}
              indexSizeMB={selectedNode.details?.indexSizeMB ?? 0}
              quotaMB={selectedNode.details?.quotaMB ?? 512}
            />
          )}

          {selectedNode.id === 'mongodb' &&
            selectedNode.details?.collections &&
            Object.keys(selectedNode.details.collections).length > 0 && (
              <div className="flex flex-wrap gap-2">
                {Object.entries(selectedNode.details.collections).map(([col, count]) => (
                  <span
                    key={col}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200/70 dark:border-slate-700"
                  >
                    <span>{formatCollectionLabel(col)}:</span>
                    <strong className="text-indigo-600 dark:text-indigo-400">{count}</strong>
                  </span>
                ))}
              </div>
            )}

          {/* Recommendation Strip */}
          <div className="flex items-start gap-2.5 p-3 rounded-xl bg-indigo-500/5 border border-indigo-500/20 text-xs text-slate-700 dark:text-slate-300">
            <CheckCircle2 className="w-4 h-4 text-indigo-500 shrink-0 mt-0.5" />
            <div>
              <span className="font-bold text-slate-900 dark:text-white">Scaling Advice: </span>
              <span>{selectedNode.recommendation}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
