// Ambient Deno global type for IDE/Node TypeScript checks on Supabase Edge Functions.
declare global {
  // eslint-disable-next-line no-var
  var Deno:
    | {
        env: { get(key: string): string | undefined };
        serve?: (handler: (req: Request) => Response | Promise<Response>) => void;
      }
    | undefined;
}

export {};
