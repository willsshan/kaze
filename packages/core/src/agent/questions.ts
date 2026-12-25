// 结构化提问挂起器（ask_user 工具）：模型在规划或遇到关键取舍时弹出单选/多选卡片向用户确认，
// 用户提交答案后经 POST /questions/:id 回传给正在等待的工具调用。
import { randomUUID } from 'node:crypto';

export type UserQuestion = {
  question: string;
  options: string[];
  multiSelect?: boolean;
};

export type QuestionEvent = {
  type: 'question';
  id: string;
  questions: UserQuestion[];
};

export type QuestionAnswers = Record<string, string[]>;

type PendingQuestion = {
  at: number;
  sessionId: string;
  questions: UserQuestion[];
  resolve: (answers: QuestionAnswers | null) => void;
};

export class Questions {
  private readonly pending = new Map<string, PendingQuestion>();

  waiting() {
    return Array.from(this.pending, ([id, { sessionId, at, questions }]) => ({
      sessionId, at, event: { type: 'question' as const, id, questions },
    }));
  }

  /** 挂起并推送问题卡片给前端；用户点跳过或停止对话时返回 null */
  ask(
    sessionId: string,
    questions: UserQuestion[],
    emit: (e: QuestionEvent) => void,
    signal?: AbortSignal,
  ): Promise<QuestionAnswers | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const id = randomUUID();
    return new Promise((resolve) => {
      const done = (ans: QuestionAnswers | null) => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        resolve(ans);
      };
      const onAbort = () => done(null);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { sessionId, at: Date.now(), questions, resolve: done });
      emit({ type: 'question', id, questions });
    });
  }

  /** 前端提交回答（answers 为 null 表示用户选择跳过、让模型自行决定） */
  answer(id: string, answers: QuestionAnswers | null): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    p.resolve(answers);
    return true;
  }
}
