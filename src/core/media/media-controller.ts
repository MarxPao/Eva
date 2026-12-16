import { EventEmitter } from 'events';

export interface MediaTrack {
  videoId: string;
  fallbackVideoIds?: string[];
  title: string;
  author: string;
  duration: string;
  seconds: number;
  thumbnail: string;
  url: string;
  source: 'youtube';
}

export type MediaPlaybackState = 'idle' | 'playing' | 'paused';
export type RepeatMode = 'off' | 'one' | 'all';

export interface MediaSnapshot {
  state: MediaPlaybackState;
  currentTrack: MediaTrack | null;
  queue: MediaTrack[];
  volume: number;
  radioMode: boolean;
  shuffleMode: boolean;
  repeatMode: RepeatMode;
  historyCount: number;
}

export interface MediaEventPayload extends MediaSnapshot {
  action:
    | 'play'
    | 'pause'
    | 'resume'
    | 'stop'
    | 'volume'
    | 'seek_relative'
    | 'seek_to'
    | 'queue_updated'
    | 'radio_updated'
    | 'modes_updated';
  seekDeltaSeconds?: number;
  seekToSeconds?: number;
}

export class MediaController extends EventEmitter {
  private state: MediaPlaybackState = 'idle';
  private currentTrack: MediaTrack | null = null;
  private queue: MediaTrack[] = [];
  private history: MediaTrack[] = [];
  private volume = 75;
  private radioMode = true;
  private shuffleMode = false;
  private repeatMode: RepeatMode = 'off';

  public getSnapshot(): MediaSnapshot {
    return {
      state: this.state,
      currentTrack: this.currentTrack,
      queue: [...this.queue],
      volume: this.volume,
      radioMode: this.radioMode,
      shuffleMode: this.shuffleMode,
      repeatMode: this.repeatMode,
      historyCount: this.history.length,
    };
  }

  public setShuffleMode(enabled: boolean): MediaSnapshot {
    this.shuffleMode = !!enabled;
    this.emitUpdate('modes_updated');
    return this.getSnapshot();
  }

  public cycleRepeatMode(explicit?: RepeatMode): MediaSnapshot {
    if (explicit) {
      this.repeatMode = explicit;
    } else {
      this.repeatMode = this.repeatMode === 'off' ? 'all' : this.repeatMode === 'all' ? 'one' : 'off';
    }
    this.emitUpdate('modes_updated');
    return this.getSnapshot();
  }

  public playBatch(tracks: MediaTrack[]): MediaSnapshot {
    if (!tracks || tracks.length === 0) return this.getSnapshot();
    const list = this.shuffleMode
      ? [...tracks].sort(() => Math.random() - 0.5)
      : [...tracks];
    const [first, ...rest] = list;
    this.queue = rest;
    return this.playNow(first);
  }

  public getRecentVideoIds(): string[] {
    const ids = new Set<string>();
    if (this.currentTrack?.videoId) ids.add(this.currentTrack.videoId);
    for (const h of this.history) ids.add(h.videoId);
    for (const q of this.queue) ids.add(q.videoId);
    return Array.from(ids);
  }

  public setRadioMode(enabled: boolean): MediaSnapshot {
    this.radioMode = !!enabled;
    this.emitUpdate('radio_updated');
    return this.getSnapshot();
  }

  private emitUpdate(action: MediaEventPayload['action'], extra?: Partial<MediaEventPayload>) {
    const payload: MediaEventPayload = {
      action,
      ...this.getSnapshot(),
      ...extra,
    };
    this.emit('media_event', payload);
  }

  public playNow(track: MediaTrack): MediaSnapshot {
    if (this.currentTrack) {
      this.history.push(this.currentTrack);
      if (this.history.length > 25) this.history.shift();
    }
    this.currentTrack = track;
    this.state = 'playing';
    this.emitUpdate('play');
    return this.getSnapshot();
  }

  public enqueue(track: MediaTrack): { startedImmediately: boolean; snapshot: MediaSnapshot } {
    if (!this.currentTrack || this.state === 'idle') {
      return { startedImmediately: true, snapshot: this.playNow(track) };
    }
    this.queue.push(track);
    this.emitUpdate('queue_updated');
    return { startedImmediately: false, snapshot: this.getSnapshot() };
  }

  public pause(): MediaSnapshot {
    if (this.currentTrack && this.state === 'playing') {
      this.state = 'paused';
      this.emitUpdate('pause');
    }
    return this.getSnapshot();
  }

  public resume(): MediaSnapshot {
    if (this.currentTrack && this.state === 'paused') {
      this.state = 'playing';
      this.emitUpdate('resume');
    }
    return this.getSnapshot();
  }

  public stop(): MediaSnapshot {
    this.state = 'idle';
    this.currentTrack = null;
    this.queue = [];
    this.emitUpdate('stop');
    return this.getSnapshot();
  }

  public next(): { played: MediaTrack | null; snapshot: MediaSnapshot } {
    if (this.repeatMode === 'one' && this.currentTrack) {
      this.state = 'playing';
      this.emitUpdate('play');
      return { played: this.currentTrack, snapshot: this.getSnapshot() };
    }
    if (this.queue.length === 0) {
      if (this.repeatMode === 'all' && this.history.length > 0) {
        const all = [...this.history, ...(this.currentTrack ? [this.currentTrack] : [])];
        this.history = [];
        const snapshot = this.playBatch(all);
        return { played: snapshot.currentTrack, snapshot };
      }
      this.stop();
      return { played: null, snapshot: this.getSnapshot() };
    }
    let nextIdx = 0;
    if (this.shuffleMode && this.queue.length > 1) {
      nextIdx = Math.floor(Math.random() * this.queue.length);
    }
    const [nextTrack] = this.queue.splice(nextIdx, 1);
    if (this.repeatMode === 'all' && this.currentTrack) {
      this.queue.push(this.currentTrack);
    }
    const snapshot = this.playNow(nextTrack);
    return { played: nextTrack, snapshot };
  }

  public previous(): { played: MediaTrack | null; snapshot: MediaSnapshot } {
    if (this.history.length === 0) {
      return { played: null, snapshot: this.getSnapshot() };
    }
    if (this.currentTrack) {
      this.queue.unshift(this.currentTrack);
    }
    const prevTrack = this.history.pop()!;
    this.currentTrack = prevTrack;
    this.state = 'playing';
    this.emitUpdate('play');
    return { played: prevTrack, snapshot: this.getSnapshot() };
  }

  public setVolume(value: number): MediaSnapshot {
    const clamped = Math.max(0, Math.min(100, Math.round(value)));
    this.volume = clamped;
    this.emitUpdate('volume');
    return this.getSnapshot();
  }

  public seekRelative(deltaSeconds: number): MediaSnapshot {
    if (this.currentTrack) {
      this.emitUpdate('seek_relative', { seekDeltaSeconds: Math.round(deltaSeconds) });
    }
    return this.getSnapshot();
  }

  public seekTo(seconds: number): MediaSnapshot {
    if (this.currentTrack) {
      this.emitUpdate('seek_to', { seekToSeconds: Math.max(0, Math.round(seconds)) });
    }
    return this.getSnapshot();
  }

  public reorderQueue(fromIndex: number, toIndex: number): MediaSnapshot {
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= this.queue.length ||
      toIndex >= this.queue.length ||
      fromIndex === toIndex
    ) {
      return this.getSnapshot();
    }
    const [moved] = this.queue.splice(fromIndex, 1);
    this.queue.splice(toIndex, 0, moved);
    this.emitUpdate('queue_updated');
    return this.getSnapshot();
  }

  public removeFromQueue(index: number): MediaSnapshot {
    if (index >= 0 && index < this.queue.length) {
      this.queue.splice(index, 1);
      this.emitUpdate('queue_updated');
    }
    return this.getSnapshot();
  }

  public playQueueIndex(index: number): { played: MediaTrack | null; snapshot: MediaSnapshot } {
    if (index < 0 || index >= this.queue.length) {
      return { played: null, snapshot: this.getSnapshot() };
    }
    const [picked] = this.queue.splice(index, 1);
    const snapshot = this.playNow(picked);
    return { played: picked, snapshot };
  }

  public clearQueue(): MediaSnapshot {
    this.queue = [];
    this.emitUpdate('queue_updated');
    return this.getSnapshot();
  }

  public reset(): void {
    this.state = 'idle';
    this.currentTrack = null;
    this.queue = [];
    this.history = [];
    this.volume = 75;
    this.radioMode = true;
  }
}

export const mediaController = new MediaController();
