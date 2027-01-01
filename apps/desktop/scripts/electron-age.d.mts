export declare const WARN_AFTER_DAYS: number;
export declare const FAIL_AFTER_DAYS: number;
export declare function electronAge(release: { version: string; published: string }, now?: number): { verdict: "ok" | "old" | "expired"; message: string };
