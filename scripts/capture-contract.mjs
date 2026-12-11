import { pathToFileURL } from 'node:url';
const tools = [];
const pi = {
    on() {}, registerCommand() {}, registerFlag() {}, registerShortcut() {},
    registerTool(tool) {
        const { name, parameters, annotations } = tool;
        // The engine's state loader can save recovered compression in Pocket.
        const description = name === 'acp_cache' ? tool.description.replace(/ Read-only\.$/, '') : tool.description;
        tools.push({ name, description, parameters, ...(annotations === undefined ? {} : { annotations }) });
    },
};
const module = await import(pathToFileURL(process.argv[2]).href);
await module.default(pi);
process.stdout.write(JSON.stringify(tools));
