import { createTRPCClient, httpLink, type TRPCClient } from "@trpc/client";
import type { AppRouter } from "@flowmind/api";
import { API_URL, authenticatedFetch } from "@/lib/api/core";

export const trpc = createTRPCClient<AppRouter>({
  links: [
    httpLink({
      url: `${API_URL}/trpc`,
      fetch: authenticatedFetch,
    }),
  ],
}) as TRPCClient<AppRouter>;
