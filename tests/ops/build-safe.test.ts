import { describe, expect, it } from "vitest";
import { resolveBuildHeapLimitMb } from "../../scripts/build-safe";

const GIB = 1024 * 1024 * 1024;

describe("scripts/build-safe adaptive heap resolution", () => {
  it("8 GB veya altı makinelerde 2560 MB seçer", () => {
    expect(
      resolveBuildHeapLimitMb({
        envOverride: "",
        nodeOptions: "",
        totalMemBytes: 8 * GIB,
        freeMemBytes: 3 * GIB,
      }),
    ).toEqual({ heapMb: 2560, source: "adaptive_low_ram" });
  });

  it("16 GB makinede boş RAM < 1024 MB ise 2560 MB seçer", () => {
    expect(
      resolveBuildHeapLimitMb({
        envOverride: "",
        nodeOptions: "",
        totalMemBytes: 16 * GIB,
        freeMemBytes: 280 * 1024 * 1024,
      }),
    ).toEqual({ heapMb: 2560, source: "adaptive_low_ram" });
  });

  it("16 GB makinede yeterli boş RAM varsa 4096 MB seçer", () => {
    expect(
      resolveBuildHeapLimitMb({
        envOverride: "",
        nodeOptions: "",
        totalMemBytes: 16 * GIB,
        freeMemBytes: 6 * GIB,
      }),
    ).toEqual({ heapMb: 4096, source: "adaptive_default" });
  });

  it("NODE_OPTIONS içindeki --max-old-space-size değerini ezmez ve son geçerli değeri alır", () => {
    expect(
      resolveBuildHeapLimitMb({
        envOverride: "",
        nodeOptions: "--max-old-space-size=2048 --max-old-space-size=3072",
        totalMemBytes: 8 * GIB,
        freeMemBytes: 200 * 1024 * 1024,
      }),
    ).toEqual({ heapMb: 3072, source: "node_options" });
  });

  it("MAS_BUILD_MAX_OLD_SPACE_MB en yüksek önceliğe sahiptir ve sınır dışı değerleri reddeder", () => {
    expect(
      resolveBuildHeapLimitMb({
        envOverride: "2816",
        nodeOptions: "--max-old-space-size=4096",
        totalMemBytes: 16 * GIB,
        freeMemBytes: 8 * GIB,
      }),
    ).toEqual({ heapMb: 2816, source: "env_override" });

    expect(
      resolveBuildHeapLimitMb({
        envOverride: "256",
        nodeOptions: "",
        totalMemBytes: 16 * GIB,
        freeMemBytes: 8 * GIB,
      }),
    ).toEqual({ heapMb: 4096, source: "adaptive_default" });
  });
});
