import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { PersonCluster, PhotrixApi } from "./photrixApi.ts";
import { overrideConfig } from "../config/config.fixture.ts";

// A stand-in Photrix API and an in-memory MCP client for the tool specs.

export type QueryOpts = Parameters<PhotrixApi["queryFiles"]>[0];

const person = (id: number, name: string | null, count = 10): PersonCluster => ({
  id: `person-${id}`,
  count,
  name,
  tags: [],
  representative: {
    path: "/a.jpg",
    fileName: "a.jpg",
    box: { x: 0, y: 0, width: 10, height: 10 },
    mimeType: "image/jpeg",
    dimensionWidth: 100,
    dimensionHeight: 100,
    regions: null,
    faceId: id,
  },
});

export const PEOPLE = [
  person(1, "Alice Diane Example", 50),
  person(2, "Bob Example", 40),
  person(3, "Alison Other", 30),
  person(4, null, 20),
];

export const fakeApi = (overrides: Partial<PhotrixApi> = {}) => {
  const queries: QueryOpts[] = [];
  const imageHeights: number[] = [];
  const api: PhotrixApi = {
    searchPhotos: async () => ({ items: [], total: 0, query: "" }),
    listPeople: async () => ({
      clusters: PEOPLE,
      totalFaces: 140,
      totalClusters: PEOPLE.length,
      pendingFaces: 0,
    }),
    getPersonPhotos: async () => ({ cluster: null }),
    queryFiles: async (opts) => {
      queries.push(opts);
      return {
        items: [
          {
            folder: "/2020/",
            fileName: "a.jpg",
            rating: 5,
            dateTaken: Date.UTC(2020, 0, 2),
          },
          { folder: "/2021/", fileName: "b.mp4", mimeType: "video/mp4" },
        ],
        total: 45,
        page: opts.page ?? 1,
        pageSize: opts.pageSize,
      };
    },
    getDateRange: async () => ({
      minDate: new Date(2019, 5, 1).getTime(),
      maxDate: new Date(2021, 5, 1).getTime(),
    }),
    getDateHistogram: async () => ({
      buckets: [],
      bucketSizeMs: 0,
      minDate: null,
      maxDate: null,
      grouping: "day",
    }),
    listFieldValues: async () => [],
    getCount: async () => ({ count: 0 }),
    fetchImage: async (_path, height) => {
      imageHeights.push(height);
      return { base64: "AAAA", mimeType: "image/jpeg" };
    },
    checkAuth: async () => "ok",
    getPersonReview: () => Promise.reject(new Error("getPersonReview not faked")),
    getPeopleProposals: async () => ({ proposals: [] }),
    getFacesForFile: async () => [],
    getFile: async () => null,
    updateFile: async () => {},
    peopleAction: <T>() => Promise.resolve({ ok: true } as T),
    ...overrides,
  };
  return { api, queries, imageHeights };
};

// Specs call jest.resetModules() before each test so the server re-reads config.
export const connect = async (api: PhotrixApi, env: Record<string, string> = {}) => {
  overrideConfig(env);
  const { buildPhotrixMcpServer } = await import("./buildServer.ts");
  const server = buildPhotrixMcpServer(api);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "spec", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: { type: string; text?: string }[];
      isError?: boolean;
    };
    return { ...result, text: result.content.map((c) => c.text ?? "").join("\n") };
  };
  const listTools = async () => (await client.listTools()).tools;
  return { call, listTools, close: () => client.close() };
};
