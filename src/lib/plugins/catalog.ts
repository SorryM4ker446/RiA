import { bundledText } from "./display";
import { t } from "@/lib/locale";
import { parsePlugin } from "./schema";

// Keep the package contents and digests identical across interface languages.
const writing = bundledText("ria.writing", "zh-CN");
const research = bundledText("ria.research", "zh-CN");
const docs = bundledText("ria.context7", "zh-CN");

// Bundled first-party entries use the same preview and installer as imported
// packages. Listing this catalog never probes a service or executes a tool.
export const pluginCatalog = [
  parsePlugin({ format: "ria-plugin", schemaVersion: 1, id: "ria.writing", name: writing.name, version: "1.0.0", author: "RiA", description: writing.description, skills: [{ id: writing.skill, name: writing.skillName, description: writing.skillDescription, instructions: "先识别文本用途、读者和语气。优先交付用户要求的成稿；保留事实、数字、专名和限制条件。没有来源的事实不要补写。对于改写，改善结构和可读性；只有确有必要时简短说明关键修改。用户未给材料时，先根据已有信息起草，标出确需补充的信息。不要声称已经保存或导出文件；需要导出时使用当前获准的文档工具并遵守授权。" }] }),
  parsePlugin({ format: "ria-plugin", schemaVersion: 1, id: "ria.research", name: research.name, version: "1.0.0", author: "RiA", description: research.description, skills: [{ id: research.skill, name: research.skillName, description: research.skillDescription, instructions: "先明确研究问题和已有材料。使用当前可用的知识检索、文件读取或联网工具查证关键事实；工具不可用时说明资料范围。区分原始材料、推论和未验证假设。比较观点时围绕同一组具体指标展开。给出简洁结论与可追溯出处，不能编造引用、网页内容或工具执行结果。遵守会话的知识范围和工具限制。" }] }),
  parsePlugin({ format: "ria-plugin", schemaVersion: 1, id: "ria.context7", name: docs.name, version: "1.0.0", author: "RiA", description: docs.description, skills: [{ id: docs.skill, name: docs.skillName, description: docs.skillDescription, instructions: "优先通过 Context7 的库匹配与文档查询工具查证问题涉及的库及其版本。先匹配库标识，再查询与用户问题直接相关的文档。以实际工具返回的内容为依据，保留版本差异，并给出可验证的代码。外部调用必须遵守授权；连接不可用时明确说明，不能假装已查询。" }], connections: [{ id: "context7", name: "Context7", config: { type: "mcp-http", url: "https://mcp.context7.com/mcp" }, credentials: [{ key: "Authorization", required: false, description: t("plugins.docs.credentials", "zh-CN") }] }] }),
];
