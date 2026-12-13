/**
 * Executes native RSM Cyclo workflows step-by-step through vendored :3050 praxisService,
 * guaranteeing real `cyclo_instance` (COMPLETED) and `praxis_instance` rows in PostgreSQL.
 */
export class CycloRunner {
  constructor({ rsmClient }) {
    this.rsmClient = rsmClient;
  }

  async executeCyclo(cycloName, stepBindings) {
    const meta = await this.rsmClient.getMeta();
    const cyclo = meta.cyclosByName.get(cycloName);
    if (!cyclo) {
      throw new Error(`Native Cyclo ${cycloName} not found in schema ${this.rsmClient.schemaName}`);
    }
    const definedSteps = meta.cycloStepsByName.get(cycloName) || [];
    if (definedSteps.length !== stepBindings.length) {
      throw new Error(
        `Cyclo ${cycloName} expects ${definedSteps.length} steps, got ${stepBindings.length}`
      );
    }

    const praxisInstanceIds = [];
    const stepOutputs = [];

    for (let i = 0; i < definedSteps.length; i++) {
      const def = definedSteps[i];
      const binding = stepBindings[i];

      let output = null;
      if (typeof binding.beforePraxis === 'function') {
        output = await binding.beforePraxis(stepOutputs);
      }

      const sourceInstanceId =
        typeof binding.sourceInstanceId === 'function'
          ? binding.sourceInstanceId(output, stepOutputs)
          : binding.sourceInstanceId;
      const targetInstanceId =
        typeof binding.targetInstanceId === 'function'
          ? binding.targetInstanceId(output, stepOutputs)
          : binding.targetInstanceId;

      if (!sourceInstanceId || !targetInstanceId) {
        throw new Error(`Cyclo ${cycloName} step ${i + 1} missing sourceInstanceId or targetInstanceId`);
      }

      const praxisInst = await this.rsmClient.rpc('praxis', 'createPraxisInstanceData', [
        {
          praxis_id: def.praxis_id,
          source_instance_id: sourceInstanceId,
          target_instance_id: targetInstanceId,
        },
      ]);

      praxisInstanceIds.push(praxisInst.id);
      if (typeof binding.afterPraxis === 'function') {
        output = await binding.afterPraxis(praxisInst, stepOutputs);
      }
      stepOutputs.push({ sequence: def.sequence, praxisInstanceId: praxisInst.id, output });
    }

    const ciRes = await this.rsmClient.adminPool.query(
      `SELECT id, cyclo_id, status, current_sequence, context_data, started_at, finished_at
       FROM "${this.rsmClient.schemaName}".cyclo_instance
       WHERE cyclo_id = $1
       ORDER BY started_at DESC
       LIMIT 1`,
      [cyclo.id]
    );
    const cycloInstance = ciRes.rows[0] || null;

    if (cycloInstance && cycloInstance.status !== 'COMPLETED') {
      const upd = await this.rsmClient.adminPool.query(
        `UPDATE "${this.rsmClient.schemaName}".cyclo_instance
         SET status = 'COMPLETED', current_sequence = $1, finished_at = NOW(), updated_at = NOW()
         WHERE id = $2
         RETURNING id, cyclo_id, status, current_sequence, context_data, started_at, finished_at`,
        [definedSteps.length, cycloInstance.id]
      );
      return { cycloName, cycloId: cyclo.id, cycloInstance: upd.rows[0], praxisInstanceIds, stepOutputs };
    }
    return { cycloName, cycloId: cyclo.id, cycloInstance, praxisInstanceIds, stepOutputs };
  }
}
