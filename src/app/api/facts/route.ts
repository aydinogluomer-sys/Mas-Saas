import { NextResponse } from "next/server";
import { getPool } from "@/lib/db";
import { loadDecisionFacts } from "@/lib/facts/engine";
import { scopeFactsForRole } from "@/lib/assistant/visibility";
import { APP_ROLES, canSeeRoute } from "@/lib/authz/matrix";
import { istanbulDateISO } from "@/lib/reports/rules";
import { requireApiSession } from "@/lib/auth";
import { apiError, withApiHandler } from "@/lib/api-response";
import { CORRELATION_HEADER } from "@/lib/correlation";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiHandler(request, async ({ requestId }) => {
    const user = await requireApiSession();
    if (!user) return apiError(401, "Yetkisiz.", { code: "unauthorized", requestId });
    if (user.mustChangePassword) {
      return apiError(403, "Devam etmeden önce şifrenizi değiştirmeniz gerekiyor.", {
        code: "forbidden",
        requestId,
      });
    }
    if (
      !(APP_ROLES as readonly string[]).includes(user.role) ||
      !canSeeRoute(user.role, "/insights")
    ) {
      return apiError(403, "Bu kaynağa erişim yetkiniz yok.", {
        code: "forbidden",
        requestId,
      });
    }

    const today = istanbulDateISO();
    const allFacts = await loadDecisionFacts(getPool(), today);
    const scoped = scopeFactsForRole(user.role, allFacts);
    return NextResponse.json(
      { today, facts: scoped.visible, withheldCount: scoped.withheld.length },
      { headers: { [CORRELATION_HEADER]: requestId } },
    );
  });
}

