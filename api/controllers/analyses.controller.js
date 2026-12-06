import crypto from "node:crypto";
import path from "node:path";
import { existsSync } from "node:fs";
import { scanRepository } from "../../analyzer/repository-scanner.js";
import { resolveRepositoryDependencies } from "../../analyzer/dependency-resolver.js";
import { buildDependencyGraph } from "../../analyzer/dependency-graph.js";
import { classifyImpactPolicies } from "../../analyzer/change-classifier.js";
import { generateImpactExplanation, calculateRiskLevel } from "../../analyzer/ai-explainer.js";
import { analyzeTestImpact } from "../../analyzer/test-impact-analyzer.js";
import { calculateDetailedRiskScore } from "../../analyzer/risk-engine.js";
import { computeGraphLayout } from "../../analyzer/graph-layout.js";
import { isGitRepository, getWorkingTreeChanges, getCommitDiff, getGitRoot, getGitBranch } from "../../analyzer/local-git.js";
import { generateAnalysisChatResponse } from "../../services/chat-assistant.js";
import { buildSymbolTable } from "../../analyzer/symbol-analyzer.js";
import { analysesStore } from "../store.js";
import { analysisQueue } from "../queue/analysis-queue.js";

/**
 * Formats in-memory graph nodes and edges using ELK.js layered layout.
 * Provides deterministic positions, crossing minimization, and rich semantic edge metadata.
 */
async function formatReactFlowGraph(graph, impactAnalysis, changedFilesSet, symbolTable = null, changes = []) {
  const SEVERITY_PRIORITY = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1, NONE: 0 };
  const impactedFilesMap = new Map();
  for (const f of impactAnalysis.allFindings) {
    if (f.affectedFile) {
      const existing = impactedFilesMap.get(f.affectedFile);
      const nextScore = SEVERITY_PRIORITY[f.severity] ?? 0;
      const existingScore = existing ? (SEVERITY_PRIORITY[existing.severity] ?? 0) : -1;
      if (
        !existing ||
        nextScore > existingScore ||
        (nextScore === existingScore && f.depth < existing.depth)
      ) {
        impactedFilesMap.set(f.affectedFile, {
          severity: f.severity,
          depth: f.depth,
        });
      }
    }
  }

  const changeTypeMap = new Map();
  if (Array.isArray(changes)) {
    for (const c of changes) {
      if (c && c.path) {
        changeTypeMap.set(c.path, c.status || (c.statusCode === "D" ? "deleted" : "modified"));
      }
    }
  }

  // 1. Build initial React Flow nodes
  const rawNodes = graph.nodes.map((nodePath) => {
    const fileName = path.basename(nodePath);
    const isChanged = changedFilesSet.has(nodePath);
    const changeStatus = changeTypeMap.get(nodePath) || (isChanged ? "modified" : null);
    const isDeleted = changeStatus === "deleted";
    const impactInfo = impactedFilesMap.get(nodePath);
    const isImpacted = Boolean(impactInfo);
    const symbolInfo = symbolTable?.get(nodePath);

    let nodeSeverity = impactInfo?.severity || "NONE";
    if (isDeleted) {
      nodeSeverity = "DELETED";
    } else if (isChanged) {
      nodeSeverity = "CHANGED";
    }

    return {
      id: nodePath,
      type: "fileNode",
      data: {
        label: fileName,
        fullPath: nodePath,
        isChanged,
        isDeleted,
        changeType: changeStatus,
        isImpacted,
        severity: nodeSeverity,
        depth: impactInfo?.depth || 0,
        publicSymbols: symbolInfo ? Array.from(symbolInfo.publicSymbols) : [],
        declarationsCount: symbolInfo ? symbolInfo.declarations.size : 0,
      },
      position: { x: 50, y: 50 },
    };
  });

  // 2. Build initial React Flow edges with rich semantic metadata
  const rawEdges = graph.edges.map((edge, idx) => {
    const sourceImpact = impactedFilesMap.get(edge.source);
    const targetImpact = impactedFilesMap.get(edge.target);
    const isSourceChanged = changedFilesSet.has(edge.source);
    const isTargetChanged = changedFilesSet.has(edge.target);
    const isTargetDeleted = changeTypeMap.get(edge.target) === "deleted";
    const isSourceDeleted = changeTypeMap.get(edge.source) === "deleted";
    const isBrokenEdge = isTargetDeleted || isSourceDeleted;

    const isEdgeImpacted = Boolean(sourceImpact || isSourceChanged || targetImpact || isTargetChanged || isBrokenEdge);
    const isDirectImpact = isTargetChanged || isSourceChanged || isBrokenEdge;

    return {
      id: `edge_${idx}_${edge.source}->${edge.target}`,
      source: edge.source,
      target: edge.target,
      label: edge.specifier,
      animated: isEdgeImpacted,
      data: {
        importer: edge.source,
        imported: edge.target,
        specifier: edge.specifier,
        importedNames: edge.importedNames || [],
        isImpacted: isEdgeImpacted,
        isDirectImpact,
        isBrokenEdge,
        impactLevel: isBrokenEdge ? "broken" : isDirectImpact ? "direct" : isEdgeImpacted ? "transitive" : "none",
        severity: isBrokenEdge ? "CRITICAL" : isTargetChanged ? (impactedFilesMap.get(edge.source)?.severity || "HIGH") : "NONE",
      },
      style: {
        stroke: isBrokenEdge ? "#f43f5e" : isDirectImpact ? "#f97316" : isEdgeImpacted ? "#f59e0b" : "#475569",
        strokeWidth: isBrokenEdge ? 2.5 : isEdgeImpacted ? 2 : 1,
        strokeDasharray: isBrokenEdge ? "5 5" : undefined,
        opacity: isEdgeImpacted ? 1 : 0.35,
      },
    };
  });

  // 3. Compute deterministic ELK layered layout
  const layoutResult = await computeGraphLayout({
    nodes: rawNodes,
    edges: rawEdges,
    mode: "impact",
  });

  return {
    nodes: layoutResult.nodes,
    edges: layoutResult.edges,
    bounds: layoutResult.bounds,
  };
}

/**
 * POST /api/v1/analyze
 * Initiates repository and change impact analysis.
 */
/**
 * Performs end-to-end repository impact analysis and caches it in analysesStore.
 */
export async function performAnalysis({
  repoPath,
  changedFiles: userChangedFiles,
  baseRef,
  maxDepth = 10,
  onProgress = null,
} = {}, userId = null) {
  const notify = (progress, stage) => {
    if (typeof onProgress === "function") {
      try {
        onProgress({ progress, stage });
      } catch {}
    }
  };

  notify(10, "Validating repository target directory...");

  // Default to sample mern repository if no path is passed
  const targetDir = repoPath
    ? path.resolve(repoPath)
    : path.resolve(process.cwd(), "tests/fixtures/mern-sample");

  if (!existsSync(targetDir)) {
    throw new Error(`Target repository directory does not exist: "${targetDir}"`);
  }

  notify(25, "Scanning repository ASTs and detecting source files...");

  // 1. Scan repository ASTs first so we know all valid code files
  const scanReport = await scanRepository(targetDir);
  const allFiles = scanReport.files.map((f) => f.path.split(path.sep).join("/"));

  let changes = [];
  const changedFilesSet = new Set();

  // Parse user inputs (supports array of strings OR comma-separated string)
  const rawUserInputs = Array.isArray(userChangedFiles)
    ? userChangedFiles
    : typeof userChangedFiles === "string"
    ? userChangedFiles.split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  const isManual = rawUserInputs.length > 0;
  const analysisMode = isManual ? "manual" : "auto-detect";
  let cleanWorkingTree = false;
  let isGit = false;
  let gitBranch = null;
  const resolvedFiles = [];
  const unresolvedFiles = [];

  if (isManual) {
    // ─── MODE 2: MANUAL INPUT MODE (Smart Path Resolution) ───
    for (const raw of rawUserInputs) {
      const normalized = raw.trim().replace(/^[.\\/]+/, "").split("\\").join("/");
      if (!normalized) continue;

      // a. Exact match against scanned repository files
      if (allFiles.includes(normalized)) {
        resolvedFiles.push(normalized);
        changedFilesSet.add(normalized);
        changes.push({
          path: normalized,
          status: "modified",
          statusCode: "M",
          isDirectRoot: true,
        });
        continue;
      }

      // b. Suffix match (e.g., "controllers/user-controller.js" -> "server/controllers/user-controller.js")
      const suffixMatches = allFiles.filter(
        (p) => p.endsWith(`/${normalized}`) || p === normalized
      );
      if (suffixMatches.length >= 1) {
        const match = suffixMatches[0];
        resolvedFiles.push(match);
        changedFilesSet.add(match);
        changes.push({
          path: match,
          status: "modified",
          statusCode: "M",
          originalInput: raw,
          isDirectRoot: true,
        });
        continue;
      }

      // c. Basename match (e.g., "user-controller.js")
      const base = path.basename(normalized);
      const baseMatches = allFiles.filter((p) => path.basename(p) === base);
      if (baseMatches.length >= 1) {
        const match = baseMatches[0];
        resolvedFiles.push(match);
        changedFilesSet.add(match);
        changes.push({
          path: match,
          status: "modified",
          statusCode: "M",
          originalInput: raw,
          isDirectRoot: true,
        });
        continue;
      }

      // If unresolved against scan, still register as target so user gets feedback
      unresolvedFiles.push(normalized);
      changedFilesSet.add(normalized);
      changes.push({
        path: normalized,
        status: "modified",
        statusCode: "M",
        unresolved: true,
        isDirectRoot: true,
      });
    }
  } else {
    // ─── MODE 1: AUTO-DETECT MODE (Git Status & Working Tree) ───
    isGit = await isGitRepository(targetDir);
    if (isGit) {
      gitBranch = await getGitBranch(targetDir);
      const gitRoot = await getGitRoot(targetDir);
      const gitResult = baseRef
        ? await getCommitDiff({ directoryPath: targetDir, baseRef })
        : await getWorkingTreeChanges(targetDir);

      for (const c of gitResult.changes) {
        const fullPath = path.resolve(gitRoot, c.path);
        const relToTarget = path.relative(targetDir, fullPath).split(path.sep).join("/");
        if (!relToTarget.startsWith("..") && !path.isAbsolute(relToTarget)) {
          changes.push({
            ...c,
            path: relToTarget,
            oldPath: c.oldPath ? path.relative(targetDir, path.resolve(gitRoot, c.oldPath)).split(path.sep).join("/") : null,
            isDirectRoot: true,
          });
          changedFilesSet.add(relToTarget);
        }
      }

      // If working tree is clean (0 changes), check recent commit diff (HEAD~1)
      if (changes.length === 0 && !baseRef) {
        try {
          const commitDiff = await getCommitDiff({ directoryPath: targetDir, baseRef: "HEAD~1" });
          for (const c of commitDiff.changes) {
            const fullPath = path.resolve(gitRoot, c.path);
            const relToTarget = path.relative(targetDir, fullPath).split(path.sep).join("/");
            if (!relToTarget.startsWith("..") && !path.isAbsolute(relToTarget)) {
              changes.push({
                ...c,
                path: relToTarget,
                isDirectRoot: true,
                fromCommit: "HEAD~1",
              });
              changedFilesSet.add(relToTarget);
            }
          }
        } catch {
          // Single commit or repo history unavailable
        }
      }

      if (changes.length === 0) {
        cleanWorkingTree = true;
      }
    }

    // Fallback if 0 changes found: pick primary entry point or first parsed file
    if (changes.length === 0) {
      const candidate = scanReport.files.find(
        (f) => f.status === "parsed" || f.status === "supported"
      );
      const fallbackPath = candidate
        ? candidate.path.split(path.sep).join("/")
        : (scanReport.files[0]?.path.split(path.sep).join("/") || "index.js");
      changes = [{ path: fallbackPath, status: "modified", statusCode: "M", isFallback: true }];
      changedFilesSet.add(fallbackPath);
    }
  }

  // 2. Resolve module dependencies & Build Symbol Table
  notify(40, "Resolving module dependencies and building symbol table...");
  const dependencies = resolveRepositoryDependencies(scanReport);
  const symbolTable = buildSymbolTable(scanReport.files);

  // 3. Build directed dependency graph
  notify(55, "Building directed dependency graph...");
  const graph = buildDependencyGraph(dependencies, allFiles);

  // 4. Apply change status impact policies (Reverse BFS & Symbol Analysis)
  notify(70, "Classifying impact policies & multi-hop blast radius...");
  const impactAnalysis = classifyImpactPolicies({
    changes,
    graph,
    maxDepth,
    unresolvedDependencies: dependencies.filter((d) => d.resolutionStatus === "unresolved-local"),
    resolvedDependencies: dependencies,
    symbolTable,
  });

  // 5. Predictive Test Impact Analysis (TIA)
  notify(82, "Running predictive test impact selection...");
  const testImpact = analyzeTestImpact({
    allFiles,
    changes,
    impactAnalysis,
    graph,
    dependencies,
  });

  // 6. Compute 0–100 Explainable Risk Score
  notify(90, "Evaluating explainable 0–100 risk score...");
  const detailedRisk = calculateDetailedRiskScore({
    summary: impactAnalysis.summary,
    changes,
    impactAnalysis,
    testImpact,
  });

  // 7. Generate React Flow visual graph with symbol metadata
  notify(95, "Generating deterministic ELK graph visual layout...");
  const reactFlowGraph = await formatReactFlowGraph(graph, impactAnalysis, changedFilesSet, symbolTable, changes);
  const riskLevel = calculateRiskLevel(impactAnalysis.summary);

  // 8. Store analysis run
  notify(98, "Finalizing analysis and caching results...");
  const analysisId = `analysis_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const analysisRecord = {
    analysisId,
    targetDir,
    mode: analysisMode,
    detectionMetadata: {
      mode: analysisMode,
      isManual,
      isGit,
      gitBranch,
      cleanWorkingTree,
      userInputs: rawUserInputs,
      resolvedFiles: isManual ? resolvedFiles : changes.map((c) => c.path),
      unresolvedFiles,
      totalChangesCount: changes.length,
    },
    status: "completed",
    coverage: scanReport.coverage,
    testImpact,
    riskScore: detailedRisk.score,
    detailedRisk,
    summary: {
      ...impactAnalysis.summary,
      mode: analysisMode,
      riskLevel,
      riskScore: detailedRisk.score,
      testImpact: {
        totalTestsCount: testImpact.totalTestsCount,
        affectedTestsCount: testImpact.affectedTestsCount,
        timeSavedPercentage: testImpact.timeSavedPercentage,
        recommendedCommand: testImpact.recommendedCommand,
      },
    },
    changes,
    graph: reactFlowGraph,
    rawGraphData: {
      totalNodes: graph.nodes.length,
      totalEdges: graph.edges.length,
    },
    impactAnalysis,
    dependencyGraph: graph,
    dependencies,
    symbolTable,
    allFiles,
  };

  await analysesStore.save(analysisId, analysisRecord, userId);
  notify(100, "Analysis completed successfully.");
  return analysisRecord;
}

// Register performAnalysis as the execution runner for background queue jobs
analysisQueue.setRunner(performAnalysis);

/**
 * Helper to fetch analysis record by ID from store.
 * Returns null if the record does not exist.
 */
async function getAnalysisRecord(id) {
  if (!id || typeof id !== "string") return null;
  return await analysesStore.get(id);
}

/**
 * POST /api/v1/analyze
 * Initiates repository and change impact analysis.
 * Supports both synchronous execution and asynchronous background queue processing.
 */
export async function runAnalysis(req, res, next) {
  try {
    const userId = req.user?.id || null;
    const isAsync =
      req.query.async === "true" ||
      req.body?.async === true ||
      req.headers["prefer"] === "respond-async" ||
      req.headers["x-async-job"] === "true";

    if (isAsync) {
      const job = analysisQueue.enqueueJob(req.body || {}, userId);
      return res.status(202).json({
        success: true,
        data: {
          jobId: job.jobId,
          status: job.status,
          progress: job.progress,
          stage: job.stage,
          pollUrl: `/api/v1/jobs/${job.jobId}`,
          eventsUrl: `/api/v1/jobs/${job.jobId}/events`,
          message: "Analysis job queued for background processing",
        },
      });
    }

    const analysisRecord = await performAnalysis(req.body || {}, userId);

    res.status(201).json({
      success: true,
      data: {
        analysisId: analysisRecord.analysisId,
        targetDir: analysisRecord.targetDir,
        status: "completed",
        summary: analysisRecord.summary,
        coverage: analysisRecord.coverage,
        testImpact: analysisRecord.testImpact,
        riskScore: analysisRecord.riskScore,
        detailedRisk: analysisRecord.detailedRisk,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/analyses/:id
 * Fetches the metadata and summary of an analysis run.
 */
export async function getAnalysis(req, res, next) {
  try {
    const { id } = req.params;
    const analysis = await getAnalysisRecord(id);

    if (!analysis) {
      return res.status(404).json({
        success: false,
        error: {
          code: "ANALYSIS_NOT_FOUND",
          message: `Analysis with ID "${id}" was not found.`,
        },
      });
    }

    res.status(200).json({
      success: true,
      data: {
        analysisId: analysis.analysisId,
        targetDir: analysis.targetDir,
        createdAt: analysis.createdAt,
        status: analysis.status,
        summary: analysis.summary,
        coverage: analysis.coverage,
        rawGraphData: analysis.rawGraphData,
        testImpact: analysis.testImpact || null,
        riskScore: analysis.riskScore ?? analysis.detailedRisk?.score ?? null,
        detailedRisk: analysis.detailedRisk || null,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/analyses/:id/graph
 * Returns React Flow compatible nodes and edges for visualization.
 */
export async function getAnalysisGraph(req, res, next) {
  try {
    const { id } = req.params;
    const analysis = await getAnalysisRecord(id);

    if (!analysis) {
      return res.status(404).json({
        success: false,
        error: {
          code: "ANALYSIS_NOT_FOUND",
          message: `Analysis with ID "${id}" was not found.`,
        },
      });
    }

    res.status(200).json({
      success: true,
      data: analysis.graph,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/analyses/:id/impact
 * Returns prioritized impact findings and recommendations.
 */
export async function getAnalysisImpact(req, res, next) {
  try {
    const { id } = req.params;
    const analysis = await getAnalysisRecord(id);

    if (!analysis) {
      return res.status(404).json({
        success: false,
        error: {
          code: "ANALYSIS_NOT_FOUND",
          message: `Analysis with ID "${id}" was not found.`,
        },
      });
    }

    const impact = analysis.impactAnalysis || {};
    res.status(200).json({
      success: true,
      data: {
        targetDir: analysis.targetDir || "",
        changedFiles: Array.isArray(analysis.changedFiles) ? analysis.changedFiles : [],
        summary: analysis.summary || {},
        brokenImports: impact.brokenImports || [],
        staleRenames: impact.staleRenames || [],
        blastRadius: Array.isArray(impact.blastRadius) ? impact.blastRadius : [],
        allFindings: impact.allFindings || [],
        testImpact: analysis.testImpact || null,
        riskScore: analysis.riskScore ?? analysis.detailedRisk?.score ?? null,
        detailedRisk: analysis.detailedRisk || null,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/analyses
 * Lists recent analysis runs (strictly user-scoped when logged in, anonymous-only when unauthenticated).
 */
export async function listAnalyses(req, res, next) {
  try {
    const userId = req.user?.id || null;
    const list = await analysesStore.list(userId);
    res.status(200).json({
      success: true,
      data: list,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/analyses/history
 * Lists historical analysis runs scoped to the authenticated user with search and pagination.
 */
export async function getAnalysisHistory(req, res, next) {
  try {
    const userId = req.user?.id || null;
    const { search = "", limit = 20, page = 1 } = req.query || {};
    const result = await analysesStore.listByUser(userId, { search, limit, page });

    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * DELETE /api/v1/analyses/:id
 * Deletes an analysis run if owned by the requesting user.
 */
export async function deleteAnalysisRecord(req, res, next) {
  try {
    const { id } = req.params;
    const userId = req.user?.id || null;

    const existing = await analysesStore.get(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        error: {
          code: "ANALYSIS_NOT_FOUND",
          message: `Analysis report "${id}" was not found.`,
          requestId: req.id,
        },
      });
    }

    const success = await analysesStore.delete(id, userId);
    if (!success) {
      return res.status(403).json({
        success: false,
        error: {
          code: "FORBIDDEN",
          message: "You do not have permission to delete this analysis report.",
          requestId: req.id,
        },
      });
    }

    res.status(200).json({
      success: true,
      message: "Analysis report removed successfully.",
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/v1/analyses/:id/pin
 * Toggles or sets the pinned/saved status of an analysis run.
 * Pinned analyses never auto-delete. Unpinned analyses expire 30 days after creation.
 */
export async function toggleAnalysisPin(req, res, next) {
  try {
    const { id } = req.params;
    const userId = req.user?.id || null;
    const { isPinned } = req.body || {};

    const updated = await analysesStore.togglePin(id, isPinned, userId);
    if (!updated) {
      return res.status(404).json({
        success: false,
        error: {
          code: "NOT_FOUND",
          message: `Analysis with ID "${id}" was not found or access denied.`,
          requestId: req.id,
        },
      });
    }

    res.status(200).json({
      success: true,
      data: updated,
      message: updated.isPinned
        ? "Analysis report pinned successfully. It will not be auto-deleted."
        : "Analysis report unpinned. It will auto-delete 30 days after its creation.",
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/analyses/:id/explain
 * Returns AI impact explanation, risk level, and GitHub PR comment markdown.
 */
export async function getAnalysisExplanation(req, res, next) {
  try {
    const { id } = req.params;
    const analysis = await getAnalysisRecord(id);

    if (!analysis) {
      return res.status(404).json({
        success: false,
        error: {
          code: "ANALYSIS_NOT_FOUND",
          message: `Analysis with ID "${id}" was not found.`,
        },
      });
    }

    let explanation = analysis.explanation;
    if (!explanation) {
      explanation = generateImpactExplanation({
        impactAnalysis: analysis.impactAnalysis || {},
        changes: analysis.changes || [],
        testImpact: analysis.testImpact || null,
      });
    }

    res.status(200).json({
      success: true,
      data: explanation,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/analyses/:id/chat
 * Handles conversational queries about the analysis and blast radius.
 */
export async function handleAnalysisChat(req, res, next) {
  try {
    const { id } = req.params;
    const { message, history = [], selectedNodeId = null } = req.body || {};

    if (!message || typeof message !== "string" || message.trim().length === 0) {
      return res.status(400).json({
        success: false,
        error: {
          code: "INVALID_REQUEST",
          message: "A non-empty 'message' string is required.",
        },
      });
    }

    const analysis = await getAnalysisRecord(id);

    if (!analysis) {
      return res.status(404).json({
        success: false,
        error: {
          code: "ANALYSIS_NOT_FOUND",
          message: `Analysis with ID "${id}" was not found.`,
        },
      });
    }

    const chatResult = await generateAnalysisChatResponse({
      analysisRecord: analysis,
      userMessage: message,
      history,
      selectedNodeId,
    });

    res.status(200).json({
      success: true,
      data: chatResult,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/analyses/:id/simulate
 * Simulates the blast radius of modifying or deleting an arbitrary file on the fly (What-If mode).
 */
export async function simulateAnalysisImpact(req, res, next) {
  try {
    const { id } = req.params;
    const { simulatedFile, changeType = "modified", simulatedSymbols = [] } = req.body || {};

    if (!simulatedFile || typeof simulatedFile !== "string" || simulatedFile.trim().length === 0) {
      return res.status(400).json({
        success: false,
        error: {
          code: "INVALID_REQUEST",
          message: "A non-empty 'simulatedFile' path string is required.",
        },
      });
    }

    const analysis = await getAnalysisRecord(id);
    if (!analysis) {
      return res.status(404).json({
        success: false,
        error: {
          code: "ANALYSIS_NOT_FOUND",
          message: `Analysis with ID "${id}" was not found.`,
        },
      });
    }

    // Retrieve or rebuild in-memory dependency graph & symbol table
    let graph = analysis.dependencyGraph;
    if (!graph && analysis.dependencies && analysis.allFiles) {
      graph = buildDependencyGraph(analysis.dependencies, analysis.allFiles);
    }
    if (!graph || !analysis.symbolTable || !analysis.dependencies) {
      const mernSampleDir = path.resolve(process.cwd(), "tests/fixtures/mern-sample");
      const isSampleOrigin =
        !analysis.targetDir ||
        String(analysis.targetDir).includes("mern-sample");
      const hasTargetDir = Boolean(analysis.targetDir && existsSync(analysis.targetDir));

      if (!hasTargetDir && !isSampleOrigin) {
        return res.status(400).json({
          success: false,
          error: {
            code: "WORKSPACE_UNAVAILABLE",
            message:
              "Original repository directory is no longer available on the server for live What-If re-simulation. Re-run the scan to refresh workspace state.",
          },
        });
      }

      const effectiveDir = hasTargetDir ? analysis.targetDir : mernSampleDir;
      const scanReport = await scanRepository(effectiveDir);
      const dependencies = resolveRepositoryDependencies(scanReport);
      const allFiles = scanReport.files.map((f) => f.path.split(path.sep).join("/"));
      graph = buildDependencyGraph(dependencies, allFiles);
      analysis.dependencyGraph = graph;
      analysis.dependencies = dependencies;
      analysis.allFiles = allFiles;
      analysis.symbolTable = buildSymbolTable(scanReport.files);
    }

    const cleanSimulatedPath = simulatedFile.split("\\").join("/").replace(/^\.\//, "");
    const simulatedChanges = [
      {
        path: cleanSimulatedPath,
        status: changeType,
        statusCode: changeType === "deleted" ? "D" : "M",
        symbols: Array.isArray(simulatedSymbols) && simulatedSymbols.length > 0 ? simulatedSymbols : undefined,
      },
    ];

    const simulatedImpact = classifyImpactPolicies({
      changes: simulatedChanges,
      graph,
      maxDepth: 10,
      unresolvedDependencies: [],
      resolvedDependencies: analysis.dependencies || [],
      symbolTable: analysis.symbolTable || null,
    });

    const simulatedGraph = await formatReactFlowGraph(
      graph,
      simulatedImpact,
      new Set([cleanSimulatedPath]),
      analysis.symbolTable || null,
      simulatedChanges
    );

    const simulatedExplanation = generateImpactExplanation({
      impactAnalysis: simulatedImpact,
      changes: simulatedChanges,
    });

    res.status(200).json({
      success: true,
      data: {
        analysisId: id,
        simulatedFile: cleanSimulatedPath,
        simulatedSymbols: Array.isArray(simulatedSymbols) ? simulatedSymbols : [],
        changeType,
        summary: simulatedImpact.summary,
        brokenSymbols: simulatedImpact.brokenSymbols || [],
        impactAnalysis: simulatedImpact,
        graph: simulatedGraph,
        explanation: simulatedExplanation,
      },
    });
  } catch (error) {
    next(error);
  }
}

