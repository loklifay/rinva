import { runRefineJob, type RefineReply, type RefineRequest } from './refineEdgeThreads';

const scope = globalThis as unknown as {
    onmessage: ((event: MessageEvent<RefineRequest>) => void) | null;
    postMessage(message: RefineReply, transfer: Transferable[]): void;
};

scope.onmessage = ({ data: { id, job } }) => {
    try {
        const data = runRefineJob(job);
        scope.postMessage({ id, data }, [data.buffer as ArrayBuffer]);
    } catch (error) {
        scope.postMessage({ id, error: String(error) }, []);
    }
};
