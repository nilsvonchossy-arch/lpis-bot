import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { PortError, Result, Store } from "../core/ports.js";

export interface FileStoreOptions<T> {
  readonly filename: string;
  readonly schemaVersion: number;
  readonly isValue: (value: unknown) => value is T;
  /** Schlüssel v migriert data von v nach v+1. */
  readonly migrations?: ReadonlyMap<number, (data: unknown) => unknown>;
}

function failure(code: PortError["code"], details: string): Result<never> {
  return { ok: false, error: { code, details } };
}

/** JSON-Hülle { schemaVersion, data } für genau eine Datei. */
export class FileStore<T> implements Store<T> {
  constructor(
    private readonly options: FileStoreOptions<T>,
    private readonly openTemporary = open,
  ) {
    if (!Number.isSafeInteger(options.schemaVersion) || options.schemaVersion < 1) {
      throw new RangeError("Invalid store schema version");
    }
  }

  async read(): Promise<Result<T | null>> {
    let json: string;
    try {
      json = await readFile(this.options.filename, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return { ok: true, value: null };
      }
      return failure("io", "read-failed");
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(json);
    } catch {
      return failure("invalid-state", "invalid-json");
    }
    if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope) ||
      !("schemaVersion" in envelope) || typeof envelope.schemaVersion !== "number" ||
      !Number.isSafeInteger(envelope.schemaVersion) || envelope.schemaVersion < 0 ||
      !Object.hasOwn(envelope, "data") || !("data" in envelope)) {
      return failure("invalid-state", "invalid-envelope");
    }
    if (envelope.schemaVersion > this.options.schemaVersion) {
      return failure("invalid-state", "newer-schema-version");
    }

    let data = envelope.data;
    for (let version = envelope.schemaVersion; version < this.options.schemaVersion; version++) {
      const migrate = this.options.migrations?.get(version);
      if (!migrate) {
        return failure("invalid-state", "missing-migration");
      }
      try {
        data = migrate(data);
      } catch {
        return failure("invalid-state", "migration-failed");
      }
    }
    return this.validate(data);
  }

  async write(value: T): Promise<Result<void>> {
    const existing = await this.read();
    if (!existing.ok) {
      return existing;
    }

    const { filename, schemaVersion } = this.options;
    let json: string;
    try {
      json = JSON.stringify({ schemaVersion, data: value });
      const encoded: { data?: unknown } = JSON.parse(json);
      if (!Object.hasOwn(encoded, "data") || !this.validate(encoded.data).ok) {
        return failure("invalid-state", "invalid-data");
      }
    } catch {
      return failure("invalid-state", "invalid-data");
    }

    const temporary = `${filename}.${randomUUID()}.tmp`;
    let created = false;
    try {
      await mkdir(dirname(filename), { recursive: true });
      const file = await this.openTemporary(temporary, "wx", 0o600);
      created = true;
      try {
        await file.writeFile(`${json}\n`, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, filename);
      return { ok: true, value: undefined };
    } catch {
      if (created) {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
      return failure("io", "write-failed");
    }
  }

  private validate(data: unknown): Result<T> {
    try {
      if (this.options.isValue(data)) {
        return { ok: true, value: data };
      }
    } catch {
      // Aufrufer erhalten auch bei Fehlern ihres Validators einen Result-Wert.
    }
    return failure("invalid-state", "invalid-data");
  }
}
