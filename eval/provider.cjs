module.exports = class SkillEvaluationProvider {
  constructor(options) {
    this.config = options.config;
    this.label = options.label;
  }

  id() {
    return this.label || this.config.provider.id;
  }

  async callApi(prompt, context, options) {
    if (!this.native) {
      const { loadApiProvider } = await import('promptfoo');
      this.native = await loadApiProvider(this.config.provider.id, {
        options: { config: this.config.provider.config },
      });
    }
    const response = await this.native.callApi(prompt, context, options);
    const cwd = this.config.provider.config.working_dir;
    if (response.metadata?.codexAppServer?.cwd && response.metadata.codexAppServer.cwd !== cwd) {
      throw new Error('Unexpected agent working directory');
    }
    return { ...response, metadata: { ...response.metadata, cwd,
      evaluationControl: this.config.evaluationControl } };
  }
};
