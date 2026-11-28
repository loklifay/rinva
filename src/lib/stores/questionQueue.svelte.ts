export interface PendingQuestion<Question, Answer> {
    /** Stable while the question is shown; the host uses it to detect a question change. */
    id: number;
    question: Question;
    resolve: (answer: Answer) => void;
}

/**
 * Queue of questions asked from code, for a host mounted once. A second question waits for
 * the first, so no promise is left unresolved.
 */
export function createQuestionQueue<Question, Answer>() {
    let queue = $state<PendingQuestion<Question, Answer>[]>([]);
    let nextId = 0;

    return {
        get current(): PendingQuestion<Question, Answer> | null {
            return queue[0] ?? null;
        },

        ask(question: Question): Promise<Answer> {
            return new Promise((resolve) => {
                queue = [...queue, { id: nextId++, question, resolve }];
            });
        },

        /** The question is removed before the promise resolves, so one asked from the continuation queues behind the waiting ones. */
        settle(answer: Answer): void {
            const [head, ...rest] = queue;
            if (!head) return;
            queue = rest;
            head.resolve(answer);
        }
    };
}
