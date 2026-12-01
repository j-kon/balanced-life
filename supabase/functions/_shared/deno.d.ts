// Ambient Deno & Supabase Edge Runtime types for IDE/Node TypeScript checks on Supabase Edge Functions.
declare module "jsr:@supabase/functions-js/edge-runtime.d.ts" {}

declare global {
  // eslint-disable-next-line no-var
  var Deno: {
    env: { get(key: string): string | undefined };
    serve: (handler: (req: Request) => Response | Promise<Response>) => void;
  };
}

export {};
