import { NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { PrismaClient } from "@prisma/client";
import { getRepoTree, getFileContent, isCodeFile, parseRepoUrl } from "@/lib/github";
import { analyzeFile } from "@/lib/analyzer";
import { scoreFile } from "@/lib/scorer";
import { buildGraph } from "@/lib/graphBuilder";
import { cache } from "@/lib/redis";
import pLimit from "p-limit";

const prisma = new PrismaClient();
const limit = pLimit(10);

function jsonResponse(body: object, status: number) {
    return NextResponse.json(body, {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

export async function POST(req: Request) {
    try {
        if (!process.env.NEXTAUTH_SECRET) {
            console.error("NEXTAUTH_SECRET is not set");
            return jsonResponse(
                { error: "Server misconfigured: NEXTAUTH_SECRET is missing. Add it to .env.local and restart." },
                500
            );
        }
        let session;
        try {
            session = await getServerSession(authOptions);
        } catch (authError) {
            console.error("Auth error in analyze:", authError);
            return jsonResponse(
                { error: "Please sign in with GitHub to analyze repositories." },
                401
            );
        }
        if (!session || !session.accessToken) {
            return jsonResponse(
                { error: "Unauthorized. Please sign in with GitHub." },
                401
            );
        }

        let body: { repoUrl?: string; branch?: string };
        try {
            body = await req.json();
        } catch {
            return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const { repoUrl, branch = "main" } = body || {};
        if (!repoUrl) {
            return jsonResponse({ error: "repoUrl is required" }, 400);
        }

        const { owner, repo } = parseRepoUrl(repoUrl);
        const cacheKey = `analysis:${owner}/${repo}:${branch}`;

        // 1. Check Cache
        let cached: string | null = null;
        try {
            cached = await cache.get(cacheKey);
        } catch (e) {
            console.warn("Cache get error:", e);
        }
        if (cached) {
            try {
                console.log(`Cache hit for ${owner}/${repo}`);
                return jsonResponse(JSON.parse(cached), 200);
            } catch {
                // ignore bad cache entry
            }
        }

        console.log(`Starting analysis for ${owner}/${repo}`);

        // 2. Fetch Repository Tree
        const tree = await getRepoTree(session.accessToken as string, owner, repo, branch);

        // Filter down to just the code files (limit to top 150 for speed/cost)
        const codeFiles = tree
            .filter((f) => f.type === "blob" && isCodeFile(f.path))
            .slice(0, 150);

        console.log(`Found ${codeFiles.length} code files to analyze out of ${tree.length} total files.`);

        // 3. Analyze Each File Concurrently using p-limit
        const fileScores = await Promise.all(
            codeFiles.map((file) =>
                limit(async () => {
                    try {
                        const content = await getFileContent(
                            session.accessToken as string,
                            owner,
                            repo,
                            file.path
                        );

                        const analysis = analyzeFile(content, file.path);

                        // Check if there's a corresponding test file
                        const hasTest = tree.some((t) => {
                            const baseName = file.name.split(".")[0];
                            return (
                                t.path.includes(baseName) &&
                                (t.path.includes("test") || t.path.includes("spec"))
                            );
                        });

                        const score = scoreFile(file, analysis, hasTest);

                        return {
                            ...file,
                            ...score,
                            dependencies: analysis.dependencies,
                        };
                    } catch (error) {
                        console.error(`Failed to analyze ${file.path}:`, error);
                        // Return a safe default if analysis fails
                        return {
                            ...file,
                            score: 0,
                            color: "red" as const,
                            label: "Advanced" as const,
                            dependencies: [],
                        };
                    }
                })
            )
        );

        // 4. Build Dependency Graph
        const graph = buildGraph(fileScores);

        const result = {
            repoUrl,
            owner,
            repo,
            fileScores,
            graph,
        };

        // 5. Store in Database & Cache
        try {
            await prisma.analysis.create({
                data: {
                    repoUrl,
                    userId: session.user.id,
                    fileTree: fileScores as any,
                    depGraph: graph as any,
                },
            });
            console.log(`Saved analysis to database for ${owner}/${repo}`);
        } catch (dbError) {
            console.error("Failed to save to database:", dbError);
        }

        try {
            await cache.set(cacheKey, JSON.stringify(result), 3600);
        } catch (e) {
            console.warn("Cache set error:", e);
        }

        return jsonResponse(result, 200);
    } catch (error: any) {
        console.error("Analysis Error:", error);
        return jsonResponse(
            { error: error?.message || "Failed to analyze repository" },
            500
        );
    }
}
