let sessionOptions = null;

export class Conversation {
  static async startSession(options) {
    sessionOptions = options;
    options.onConnect?.();
    return {
      sendUserMessage() {},
      sendContextualUpdate() {},
      async endSession() { options.onDisconnect?.(); },
    };
  }
}

export const getSessionOptions = () => sessionOptions;
