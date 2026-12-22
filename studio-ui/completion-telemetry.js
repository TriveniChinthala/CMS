export function logCompletionEvent(event, fields, { metric, level = 'info' } = {}) {
  const now = new Date();
  const entry = { time: now.toISOString(), event, service: 'studio-express', level, ...fields };
  if (metric) {
    entry[metric] = 1;
    entry._aws = {
      Timestamp: now.getTime(),
      CloudWatchMetrics: [{
        Namespace: 'AgentStudio/Completion',
        Dimensions: [['service']],
        Metrics: [{ Name: metric, Unit: 'Count' }],
      }],
    };
  }
  console.error(JSON.stringify(entry));
}
