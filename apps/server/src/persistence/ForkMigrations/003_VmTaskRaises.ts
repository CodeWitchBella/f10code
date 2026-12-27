import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // By the first VM of a tree. `raise_json` is a `VmTaskRaise`, where no limit is "unlimited".
  yield* sql`
    CREATE TABLE f10_vm_task_raises (
      root_vm_id TEXT PRIMARY KEY,
      raise_json TEXT NOT NULL
    )
  `;
});
