export interface GroupRow {
  readonly lv: string;
  readonly free: number | null;
  readonly button: {
    readonly action: "register" | "waitlist" | "unregister" | "leave-waitlist";
    readonly label: string;
    readonly enabled: boolean;
  } | null;
}

export type PageSnapshot =
  | {
    readonly kind: "GROUPS";
    readonly opensAt: number | null;
    readonly rowsByLv: Readonly<Partial<Record<string, GroupRow>>>;
    readonly alert: string | null;
  }
  | { readonly kind: "LOGGED_OUT" }
  | { readonly kind: "BUSY" }
  | { readonly kind: "NO_TABLE" };
