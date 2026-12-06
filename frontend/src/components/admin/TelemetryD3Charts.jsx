import React, { useMemo, useState } from 'react';
import {
  arc as d3Arc,
  area as d3Area,
  curveMonotoneX,
  line as d3Line,
  linkHorizontal as d3LinkHorizontal,
  pie as d3Pie,
  scaleLinear as d3ScaleLinear,
  scalePoint as d3ScalePoint,
} from 'd3';

const STATUS_HEX = {
  healthy: '#10b981',
  warning: '#f59e0b',
  critical: '#f43f5e',
  unconfigured: '#64748b',
};

/**
 * 1. Radial Quota Gauge Ring built with d3.arc()
 */
export function RadialQuotaGauge({ percent = 0, status = 'healthy', configured = true, size = 48 }) {
  const numericPct = Math.max(0, Math.min(100, Number(percent) || 0));
  const colorHex = STATUS_HEX[status] || STATUS_HEX.unconfigured;

  const { trackPath, valuePath, half } = useMemo(() => {
    const h = size / 2;
    const outerR = h - 2;
    const innerR = outerR - 5;

    const trackGen = d3Arc()
      .innerRadius(innerR)
      .outerRadius(outerR)
      .startAngle(0)
      .endAngle(Math.PI * 2);

    const endRatio = configured ? Math.max(0.03, numericPct / 100) : 0;
    const valueGen = d3Arc()
      .innerRadius(innerR)
      .outerRadius(outerR)
      .startAngle(0)
      .endAngle(endRatio * Math.PI * 2)
      .cornerRadius(3);

    return {
      half: h,
      trackPath: trackGen() || '',
      valuePath: configured ? valueGen() || '' : '',
    };
  }, [configured, numericPct, size]);

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className="shrink-0"
      aria-label={configured ? `${numericPct}% usage` : 'Optional service'}
    >
      <g transform={`translate(${half}, ${half})`}>
        <path d={trackPath} className="fill-slate-200 dark:fill-slate-800" />
        {valuePath && <path d={valuePath} fill={colorHex} />}
        <text
          textAnchor="middle"
          dy="0.35em"
          className="fill-slate-800 dark:fill-slate-100 text-[10px] font-extrabold select-none"
        >
          {configured ? `${Math.round(numericPct)}%` : 'OFF'}
        </text>
      </g>
    </svg>
  );
}

/**
 * 2. Smooth 7-Day Wave/Area Chart built with d3.scalePoint, d3.scaleLinear, d3.area & d3.line
 */
export function D3GrowthAreaChart({ days = [] }) {
  const [hoveredIdx, setHoveredIdx] = useState(null);

  const width = 560;
  const height = 175;
  const margin = { top: 16, right: 16, bottom: 26, left: 28 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;

  const {
    userAreaPath,
    userLinePath,
    analysisAreaPath,
    analysisLinePath,
    points,
    yTicks,
    yScaleMax,
  } = useMemo(() => {
    if (!Array.isArray(days) || days.length === 0) {
      return {
        userAreaPath: '',
        userLinePath: '',
        analysisAreaPath: '',
        analysisLinePath: '',
        points: [],
        yTicks: [
          { val: 0, pos: innerH },
          { val: 1, pos: 0 },
        ],
        yScaleMax: 1,
      };
    }

    const maxVal = Math.max(
      2,
      ...days.map((d) => Math.max(d.newUsers || 0, d.newAnalyses || 0))
    );

    const x = d3ScalePoint()
      .domain(days.map((d) => d.date))
      .range([0, innerW])
      .padding(0.15);

    const y = d3ScaleLinear().domain([0, maxVal]).nice().range([innerH, 0]);

    const userArea = d3Area()
      .x((d) => x(d.date) ?? 0)
      .y0(innerH)
      .y1((d) => y(d.newUsers || 0))
      .curve(curveMonotoneX);

    const userLine = d3Line()
      .x((d) => x(d.date) ?? 0)
      .y((d) => y(d.newUsers || 0))
      .curve(curveMonotoneX);

    const analysisArea = d3Area()
      .x((d) => x(d.date) ?? 0)
      .y0(innerH)
      .y1((d) => y(d.newAnalyses || 0))
      .curve(curveMonotoneX);

    const analysisLine = d3Line()
      .x((d) => x(d.date) ?? 0)
      .y((d) => y(d.newAnalyses || 0))
      .curve(curveMonotoneX);

    const computedPts = days.map((d) => ({
      ...d,
      cx: x(d.date) ?? 0,
      cyUser: y(d.newUsers || 0),
      cyAnalysis: y(d.newAnalyses || 0),
    }));

    return {
      userAreaPath: userArea(days) || '',
      userLinePath: userLine(days) || '',
      analysisAreaPath: analysisArea(days) || '',
      analysisLinePath: analysisLine(days) || '',
      points: computedPts,
      yTicks: y.ticks(3).map((val) => ({ val, pos: y(val) })),
      yScaleMax: y.domain()[1] || maxVal,
    };
  }, [days, innerH, innerW]);

  const activePoint =
    hoveredIdx !== null && points[hoveredIdx]
      ? points[hoveredIdx]
      : points[points.length - 1] || null;

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" />
            New Users
          </span>
          <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300">
            <span className="w-2.5 h-2.5 rounded-full bg-indigo-500" />
            Analyses
          </span>
        </div>

        {activePoint && (
          <span className="px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-200">
            {activePoint.label}: <strong className="text-emerald-600 dark:text-emerald-400">{activePoint.newUsers} users</strong> &bull;{' '}
            <strong className="text-indigo-600 dark:text-indigo-400">{activePoint.newAnalyses} analyses</strong>
          </span>
        )}
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-40 sm:h-44 overflow-visible"
        role="img"
        aria-label="7-day daily growth trend area chart"
      >
        <defs>
          <linearGradient id="d3UsersGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#10b981" stopOpacity="0.34" />
            <stop offset="100%" stopColor="#10b981" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id="d3AnalysesGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#6366f1" stopOpacity="0.34" />
            <stop offset="100%" stopColor="#6366f1" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        <g transform={`translate(${margin.left}, ${margin.top})`}>
          {/* Horizontal grid lines */}
          {yTicks.map((t) => (
            <g key={t.val} transform={`translate(0, ${t.pos})`}>
              <line
                x1={0}
                x2={innerW}
                y1={0}
                y2={0}
                className="stroke-slate-200 dark:stroke-slate-800"
                strokeDasharray="3 3"
              />
              <text
                x={-8}
                dy="0.32em"
                textAnchor="end"
                className="fill-slate-400 dark:fill-slate-500 text-[9px] font-semibold"
              >
                {t.val}
              </text>
            </g>
          ))}

          {/* Smooth Area Fills */}
          {analysisAreaPath && <path d={analysisAreaPath} fill="url(#d3AnalysesGrad)" />}
          {userAreaPath && <path d={userAreaPath} fill="url(#d3UsersGrad)" />}

          {/* Smooth Curve Lines */}
          {analysisLinePath && (
            <path
              d={analysisLinePath}
              fill="none"
              stroke="#6366f1"
              strokeWidth={2.5}
              strokeLinecap="round"
            />
          )}
          {userLinePath && (
            <path
              d={userLinePath}
              fill="none"
              stroke="#10b981"
              strokeWidth={2.5}
              strokeLinecap="round"
            />
          )}

          {/* Hover / Tap Guide Line */}
          {activePoint && (
            <line
              x1={activePoint.cx}
              x2={activePoint.cx}
              y1={0}
              y2={innerH}
              className="stroke-slate-400/50 dark:stroke-slate-600/70"
              strokeDasharray="3 3"
            />
          )}

          {/* Interactive Day Nodes + X Axis Labels */}
          {points.map((pt, idx) => {
            const isActive = activePoint?.date === pt.date;
            const colWidth = innerW / Math.max(1, points.length);
            return (
              <g key={pt.date}>
                <circle
                  cx={pt.cx}
                  cy={pt.cyAnalysis}
                  r={isActive ? 4.5 : 3}
                  fill="#6366f1"
                  stroke="#ffffff"
                  strokeWidth={1.5}
                />
                <circle
                  cx={pt.cx}
                  cy={pt.cyUser}
                  r={isActive ? 4.5 : 3}
                  fill="#10b981"
                  stroke="#ffffff"
                  strokeWidth={1.5}
                />
                <text
                  x={pt.cx}
                  y={innerH + 16}
                  textAnchor="middle"
                  className={`text-[9.5px] font-semibold ${
                    isActive
                      ? 'fill-indigo-600 dark:fill-indigo-300 font-bold'
                      : 'fill-slate-500 dark:fill-slate-400'
                  }`}
                >
                  {pt.label}
                </text>

                {/* Invisible wide hit-area for smooth mouse & mobile touch interaction */}
                <rect
                  x={pt.cx - colWidth / 2}
                  y={0}
                  width={colWidth}
                  height={innerH + 22}
                  fill="transparent"
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onClick={() => setHoveredIdx(idx)}
                />
              </g>
            );
          })}

          <text
            x={innerW}
            y={-4}
            textAnchor="end"
            className="fill-slate-400 text-[9px] font-medium"
          >
            Scale max: {yScaleMax}/day
          </text>
        </g>
      </svg>
    </div>
  );
}

/**
 * 3A. Gateway Connector (Frontend -> Express API) using d3.linkHorizontal + animated packet dot
 */
export function D3FlowchartGatewayEdge({ status = 'healthy', active = false }) {
  const color = STATUS_HEX[status] || STATUS_HEX.healthy;
  const pathD = useMemo(
    () =>
      d3LinkHorizontal()({
        source: [0, 30],
        target: [82, 30],
      }) || 'M 0 30 L 82 30',
    []
  );

  return (
    <svg viewBox="0 0 90 60" className="w-full h-14 overflow-visible" aria-hidden="true">
      <path
        d={pathD}
        fill="none"
        stroke={color}
        strokeWidth={active ? 3 : 2}
        strokeOpacity={0.75}
        strokeDasharray="5 4"
      />
      <polygon points="80,25 90,30 80,35" fill={color} />
      <circle r="3.5" fill={color}>
        <animateMotion dur="2s" repeatCount="indefinite" path={pathD} />
      </circle>
    </svg>
  );
}

/**
 * 3B. Downstream Fan-Out Connectors (Express API -> 5 Services) using d3.linkHorizontal + animated packet flow
 */
export function D3FlowchartFanOutEdges({ downstreamNodes = [], selectedNodeId, yAnchors = [] }) {
  const linkGenerator = useMemo(() => d3LinkHorizontal(), []);

  const links = useMemo(
    () =>
      downstreamNodes.map((dn, idx) => {
        const targetY = yAnchors[idx] ?? 250;
        const pathD =
          linkGenerator({
            source: [0, 250],
            target: [102, targetY],
          }) || `M 0 250 L 102 ${targetY}`;
        return {
          id: dn.id,
          status: dn.status,
          configured: dn.configured,
          targetY,
          pathD,
          color: STATUS_HEX[dn.status] || STATUS_HEX.unconfigured,
          dur: `${2.1 + idx * 0.35}s`,
        };
      }),
    [downstreamNodes, linkGenerator, yAnchors]
  );

  return (
    <svg viewBox="0 0 110 500" className="w-full h-full overflow-visible" preserveAspectRatio="none" aria-hidden="true">
      {links.map((lk) => {
        const isActive = selectedNodeId === lk.id || selectedNodeId === 'express-api';
        return (
          <g key={lk.id}>
            <path
              d={lk.pathD}
              fill="none"
              stroke={lk.color}
              strokeWidth={isActive ? 3 : 1.75}
              strokeOpacity={isActive ? 0.95 : 0.55}
              strokeDasharray={lk.status === 'unconfigured' ? '4 4' : undefined}
            />
            <circle cx="104" cy={lk.targetY} r="3.5" fill={lk.color} />
            {lk.configured !== false && (
              <circle r={isActive ? '3.5' : '2.75'} fill={lk.color}>
                <animateMotion dur={lk.dur} repeatCount="indefinite" path={lk.pathD} />
              </circle>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/**
 * 4. MongoDB Storage Donut Breakdown built with d3.pie() & d3.arc()
 */
export function MongoStorageDonutChart({ dataSizeMB = 0, indexSizeMB = 0, quotaMB = 512 }) {
  const safeQuota = Math.max(1, Number(quotaMB) || 512);
  const safeData = Math.max(0, Number(dataSizeMB) || 0);
  const safeIndex = Math.max(0, Number(indexSizeMB) || 0);
  const usedTotal = safeData + safeIndex;
  const freeMB = Math.max(0, Math.round((safeQuota - usedTotal) * 100) / 100);
  const freePct = Math.max(0, Math.round((freeMB / safeQuota) * 100));

  const slices = useMemo(() => {
    const raw = [
      { key: 'data', label: 'Data Size', value: safeData, color: '#6366f1' },
      { key: 'index', label: 'Index Size', value: safeIndex, color: '#f59e0b' },
      { key: 'free', label: 'Free Headroom', value: Math.max(0.01, freeMB), color: '#10b981' },
    ];

    const pieGen = d3Pie()
      .value((d) => d.value)
      .sort(null)
      .padAngle(0.03);

    const arcGen = d3Arc().innerRadius(30).outerRadius(44).cornerRadius(3);

    return pieGen(raw).map((datum) => ({
      ...datum.data,
      pathD: arcGen(datum) || '',
    }));
  }, [freeMB, safeData, safeIndex]);

  return (
    <div className="flex flex-wrap items-center gap-4 p-3 rounded-xl bg-slate-50/80 dark:bg-slate-950/60 border border-slate-200/70 dark:border-slate-800">
      <svg width="96" height="96" viewBox="0 0 96 96" className="shrink-0" aria-label="MongoDB storage breakdown donut">
        <g transform="translate(48, 48)">
          {slices.map((sl) => (
            <path
              key={sl.key}
              d={sl.pathD}
              fill={sl.color}
              fillOpacity={sl.key === 'free' ? 0.3 : 0.92}
            />
          ))}
          <text
            textAnchor="middle"
            dy="-0.15em"
            className="fill-slate-900 dark:fill-white text-[12px] font-extrabold"
          >
            {freePct}%
          </text>
          <text
            textAnchor="middle"
            dy="1.1em"
            className="fill-slate-500 dark:fill-slate-400 text-[9px] font-semibold"
          >
            Free
          </text>
        </g>
      </svg>

      <div className="space-y-1.5 text-xs min-w-0 flex-1">
        <div className="font-bold text-slate-900 dark:text-white">
          Storage Breakdown (vs {safeQuota} MB Tier)
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
            <span className="w-2.5 h-2.5 rounded-sm bg-indigo-500" />
            Data: <strong>{safeData} MB</strong>
          </span>
          <span className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
            <span className="w-2.5 h-2.5 rounded-sm bg-amber-500" />
            Indexes: <strong>{safeIndex} MB</strong>
          </span>
          <span className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
            <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500/50" />
            Free: <strong>{freeMB} MB</strong>
          </span>
        </div>
      </div>
    </div>
  );
}
