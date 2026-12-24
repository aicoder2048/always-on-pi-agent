import { connection, transaction, type AppHost } from "../../../runtime/app-api.ts";

export function atomic(store: AppHost["db"], run: () => void) {
  transaction(connection(store, "remind"), run);
}
