// Stub: nossas tools usam Zod, não JSON Schema bruto, então o validador
// ajv de fallback do SDK nunca é chamado de verdade. Isso evita puxar
// ~150KB de ajv+ajv-formats pro bundle só por causa de um import estático
// que o SDK faz incondicionalmente (mesmo sem uso real em runtime).
export default class AjvStub {
  compile() {
    return () => true;
  }
  getSchema() {
    return undefined;
  }
  errorsText() {
    return "";
  }
}
export { AjvStub as Ajv };
