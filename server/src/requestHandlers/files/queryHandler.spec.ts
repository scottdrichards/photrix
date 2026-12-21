import { describe, expect, it, jest } from "@jest/globals";
import type http from "node:http";
import type { IndexDatabase } from "../../indexDatabase/indexDatabase.ts";
import { queryHandler } from "./queryHandler.ts";

const createMockResponse = (endImpl?: (chunk?: string) => unknown) => {
  let body = "";

  const res = {
    writeHead: jest.fn(),
    end: jest.fn((chunk?: string) => {
      if (endImpl) {
        return endImpl(chunk);
      }
      if (chunk) {
        body += chunk;
      }
      return res;
    }),
  } as unknown as http.ServerResponse;

  return {
    res,
    getBody: () => body,
  };
};

describe("queryHandler", () => {
  it("returns date range aggregate response", async () => {
    const { res, getBody } = createMockResponse();
    const database = {
      stats: {
        getDateRange: jest.fn(() => ({
          minDate: new Date("2024-01-01T00:00:00.000Z"),
          maxDate: new Date("2024-12-31T00:00:00.000Z"),
        })),
      },
      maintenance: { getDefaultExclusionFilter: async () => null },
    } as unknown as IndexDatabase;

    await queryHandler(
      new URL("http://localhost/api/files/?aggregate=dateRange"),
      "/",
      database,
      res,
    );

    expect(database.stats.getDateRange).toHaveBeenCalled();
    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(200);
    expect(JSON.parse(getBody())).toEqual({
      minDate: new Date("2024-01-01T00:00:00.000Z").getTime(),
      maxDate: new Date("2024-12-31T00:00:00.000Z").getTime(),
    });
  });

  it("returns date histogram aggregate response", async () => {
    const { res, getBody } = createMockResponse();
    const histogram = {
      buckets: [{ start: 1, end: 2, count: 3 }],
      bucketSizeMs: 1,
      minDate: 1,
      maxDate: 2,
      grouping: "day" as const,
    };
    const database = {
      stats: { getDateHistogram: jest.fn(() => histogram) },
      maintenance: { getDefaultExclusionFilter: async () => null },
    } as unknown as IndexDatabase;

    await queryHandler(
      new URL("http://localhost/api/files/?aggregate=dateHistogram"),
      "/",
      database,
      res,
    );

    expect(database.stats.getDateHistogram).toHaveBeenCalled();
    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(200);
    expect(JSON.parse(getBody())).toEqual(histogram);
  });

  it("returns people aggregate response", async () => {
    const { res, getBody } = createMockResponse();
    const database = {
      faceClusters: {
        queryFaceClusters: jest.fn(() => ({
          clusters: [
            {
              id: "person-1",
              count: 2,
              representative: {
                path: "/a.jpg",
                fileName: "a.jpg",
                box: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
                mimeType: "image/jpeg",
                dimensionWidth: 1000,
                dimensionHeight: 800,
              },
              faces: [],
            },
          ],
          totalFaces: 2,
          totalClusters: 1,
        })),
        // No standing exclusion filter configured.,
      },
      maintenance: { getDefaultExclusionFilter: async () => null },
    } as unknown as IndexDatabase;

    await queryHandler(
      new URL("http://localhost/api/files/?aggregate=people"),
      "/",
      database,
      res,
    );

    expect(database.faceClusters.queryFaceClusters).toHaveBeenCalled();
    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(200);
    expect(JSON.parse(getBody())).toEqual({
      clusters: [
        {
          id: "person-1",
          count: 2,
          representative: {
            path: "/a.jpg",
            fileName: "a.jpg",
            box: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
            mimeType: "image/jpeg",
            dimensionWidth: 1000,
            dimensionHeight: 800,
          },
          faces: [],
        },
      ],
      totalFaces: 2,
      totalClusters: 1,
    });
  });

  it("passes the optional cluster id through for face PCA", async () => {
    const { res, getBody } = createMockResponse();
    const database = {
      faceClusters: {
        getFaceClustersPCA: jest.fn(async () => ({
          points: [
            {
              id: "person-7",
              count: 120,
              name: null,
              representative: {
                path: "/a.jpg",
                fileName: "a.jpg",
                box: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
                mimeType: "image/jpeg",
                dimensionWidth: 1000,
                dimensionHeight: 800,
              },
              x: 0,
              y: 0,
              z: 0,
              focused: true,
            },
          ],
        })),
        // No standing exclusion filter configured.,
      },
      maintenance: { getDefaultExclusionFilter: async () => null },
    } as unknown as IndexDatabase;

    await queryHandler(
      new URL(
        "http://localhost/api/files/?aggregate=faceCentroidsPCA&clusterId=person-7",
      ),
      "/",
      database,
      res,
    );

    expect(database.faceClusters.getFaceClustersPCA).toHaveBeenCalledWith("person-7");
    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(200);
    expect(JSON.parse(getBody()).points[0]?.focused).toBe(true);
  });

  it("returns cluster response with parsed bounds and default cluster size", async () => {
    const { res, getBody } = createMockResponse();
    const database = {
      geo: {
        queryGeoClusters: jest.fn(() => ({
          clusters: [
            { latitude: 1, longitude: 2, count: 1, samplePath: null, sampleName: null },
          ],
          total: 1,
        })),
      },
      maintenance: { getDefaultExclusionFilter: async () => null },
    } as unknown as IndexDatabase;

    await queryHandler(
      new URL("http://localhost/api/files/?cluster=true&west=-1&east=1&north=2&south=-2"),
      "/photos",
      database,
      res,
    );

    expect(database.geo.queryGeoClusters).toHaveBeenCalledWith({
      filter: {
        operation: "and",
        conditions: [{ folder: { folder: "/photos", recursive: false } }],
      },
      clusterSize: 0.00002,
      bounds: { west: -1, east: 1, north: 2, south: -2 },
    });
    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(200);
    expect(JSON.parse(getBody()).total).toBe(1);
  });

  it("returns count-only response when count=true", async () => {
    const { res, getBody } = createMockResponse();
    const database = {
      queryFiles: jest.fn(async () => ({
        items: [{ fileName: "a.jpg", folder: "/" }],
        total: 12,
        page: 1,
        pageSize: 10,
      })),
      maintenance: { getDefaultExclusionFilter: async () => null },
    } as unknown as IndexDatabase;

    await queryHandler(
      new URL(
        "http://localhost/api/files/?count=true&metadata=mimeType,folder&page=2&pageSize=5",
      ),
      "/",
      database,
      res,
    );

    expect(database.queryFiles).toHaveBeenCalled();
    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(200);
    expect(JSON.parse(getBody())).toEqual({ count: 12 });
  });

  it("returns 413 when response serialization fails with invalid string length", async () => {
    let shouldThrow = true;
    const { res } = createMockResponse((chunk?: string) => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error("Invalid string length");
      }
      return chunk;
    });
    const database = {
      queryFiles: jest.fn(async () => ({
        items: [{ fileName: "a.jpg", folder: "/" }],
        total: 1,
        page: 1,
        pageSize: 1,
      })),
      maintenance: { getDefaultExclusionFilter: async () => null },
    } as unknown as IndexDatabase;

    await queryHandler(new URL("http://localhost/api/files/"), "/", database, res);

    expect((res.writeHead as jest.Mock).mock.calls.at(-1)?.[0]).toBe(413);
    const payloadRaw = (res.end as jest.Mock).mock.calls.at(-1)?.[0] as string;
    const payload = JSON.parse(payloadRaw);
    expect(payload.error).toBe("Response too large");
  });

  describe("with a share filter", () => {
    const shareFilter = { folder: { folder: "/shared/", recursive: true } };
    const run = async (
      query: string,
      database: Partial<Record<keyof IndexDatabase, unknown>>,
    ) => {
      const { res, getBody } = createMockResponse();
      await queryHandler(
        new URL(`http://localhost/api/files/?${query}`),
        "/",
        {
          ...database,
          maintenance: {
            getDefaultExclusionFilter: jest.fn(async () => ({ rating: 1 })),
          },
        } as unknown as IndexDatabase,
        res,
        shareFilter,
      );
      return { status: (res.writeHead as jest.Mock).mock.calls[0]?.[0], body: getBody() };
    };

    it("refuses the whole-library face PCA", async () => {
      const getFaceClustersPCA = jest.fn();
      const { status } = await run("aggregate=faceCentroidsPCA", {
        faceClusters: { getFaceClustersPCA },
      });
      expect(status).toBe(403);
      expect(getFaceClustersPCA).not.toHaveBeenCalled();
    });

    it("refuses faces for a file outside the share", async () => {
      const getPeopleFacesForFile = jest.fn();
      const fileMatchesFilter = jest.fn(async () => false);
      const { status } = await run("aggregate=facesForFile&path=/private/a.jpg", {
        faces: { getPeopleFacesForFile },
        fileQueries: { fileMatchesFilter },
      });
      expect(status).toBe(403);
      expect(fileMatchesFilter).toHaveBeenCalledWith("/private/a.jpg", shareFilter);
      expect(getPeopleFacesForFile).not.toHaveBeenCalled();
    });

    it("lists only a moment cluster's members inside the share", async () => {
      const getMomentClusterDetail = jest.fn(async () => null);
      await run("aggregate=momentClusterDetail&clusterId=7", {
        moments: { getMomentClusterDetail },
      });
      expect(getMomentClusterDetail).toHaveBeenCalledWith("7", shareFilter);
    });

    // The share filter already carries the owner's default exclusions (see
    // resolveShareFilter), so `includeExcluded` can't lift them.
    it("bounds the file query by the share as its scope, whatever includeExcluded says", async () => {
      const queryFiles = jest.fn(async () => ({
        items: [],
        total: 0,
        page: 1,
        pageSize: 1,
      }));
      const getDefaultExclusionFilter = jest.fn(async () => ({ rating: 1 }));
      await run("expandToFolder=true&includeExcluded=true", {
        queryFiles,
        maintenance: { getDefaultExclusionFilter },
      });
      expect(getDefaultExclusionFilter).not.toHaveBeenCalled();
      expect(queryFiles).toHaveBeenCalledWith(
        expect.objectContaining({ scope: shareFilter, expandToFolder: true }),
      );
    });
  });

  describe("request validation", () => {
    const runQuery = async (query: string) => {
      const { res } = createMockResponse();
      const queryFiles = jest.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 1 }));
      const database = {
        queryFiles,
        maintenance: { getDefaultExclusionFilter: async () => null },
      } as unknown as IndexDatabase;
      await queryHandler(new URL(`http://localhost/api/files/?${query}`), "/", database, res);
      return { status: (res.writeHead as jest.Mock).mock.calls[0]?.[0], queryFiles };
    };

    it.each([
      ["filter=%7Bnot-json"],
      ["filter=42"],
      ["pageSize=-1"],
      ["pageSize=abc"],
      ["pageSize=2.5"],
      ["page=abc"],
    ])("answers 400 for %s without querying", async (query) => {
      const { status, queryFiles } = await runQuery(query);
      expect(status).toBe(400);
      expect(queryFiles).not.toHaveBeenCalled();
    });

    it("passes a valid page and pageSize through", async () => {
      const { status, queryFiles } = await runQuery("page=3&pageSize=50");
      expect(status).toBe(200);
      expect(queryFiles).toHaveBeenCalledWith(expect.objectContaining({ page: 3, pageSize: 50 }));
    });
  });
});
