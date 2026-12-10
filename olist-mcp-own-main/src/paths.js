import path from "node:path";
import { fileURLToPath } from "node:url";

// Raiz do projeto = uma pasta acima de src/. Usamos isso (em vez de
// process.cwd()) porque o Claude Desktop pode iniciar este processo com
// um diretório de trabalho diferente do diretório do projeto.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, "..");
export const CONFIG_PATH = path.join(PROJECT_ROOT, "config.json");
export const TOKENS_PATH = path.join(PROJECT_ROOT, "tokens.json");
