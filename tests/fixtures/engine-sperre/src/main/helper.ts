// Zweite Ebene: dynamischer Import, den der Walker ebenfalls verfolgen muss.
export const helper = async () => (await import("../core/engine/fire-loop.js")).fireLoop;
