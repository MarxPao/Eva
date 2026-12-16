declare module 'yt-search' {
  interface YtVideoResult {
    videoId: string;
    title: string;
    author?: { name?: string };
    timestamp?: string;
    seconds?: number;
    thumbnail?: string;
    image?: string;
    url: string;
  }
  interface YtSearchResult {
    videos: YtVideoResult[];
  }
  function yts(query: string): Promise<YtSearchResult>;
  export default yts;
}
