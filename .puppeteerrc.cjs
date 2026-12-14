// GitHub runners test the collector with fixtures. Their Chrome cache is not packaged.
module.exports = { skipDownload: process.env.GITHUB_ACTIONS === "true" };
