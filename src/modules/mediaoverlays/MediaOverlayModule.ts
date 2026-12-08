/*
 * Copyright 2018-2020 DITA (AM Consulting LLC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Developed on behalf of: Bibliotheca LLC
 * Licensed to: Bibliotheca LLC under one or more contributor license agreements.
 */

import { Publication } from "../../model/Publication";
import { IFrameNavigator } from "../../navigator/IFrameNavigator";
import { ReaderModule } from "../ReaderModule";
import { Link } from "../../model/Link";
import { MediaOverlayNode } from "r2-shared-js/dist/es6-es2015/src/models/media-overlay";
import { TaJsonDeserialize } from "../../utils/JsonUtil";
import {
  MediaOverlaySettings,
  R2_MO_CLASS_ACTIVE,
} from "./MediaOverlaySettings";
import * as HTMLUtilities from "../../utils/HTMLUtilities";
import log from "loglevel";
import { throttle } from "lodash";

log.setLevel("trace", true);
// Media Overlays
// Synchronized Narration
// Synchronized Media
// Read Along
// Read Aloud

export interface MediaOverlayModuleAPI {
  started?: any;
  /** Called when the module stops playback itself (not on external stopReadAloud()). */
  stopped?: () => void;
  paused?: any;
  resumed?: any;
  finished?: any;
  updateSettings?: any;
}
export interface MediaOverlayModuleProperties {
  color?: string;
  autoScroll?: boolean;
  autoTurn?: boolean;
  volume?: number;
  rate?: number;
  wait?: number;
  hideLayer?: boolean;
}
export interface MediaOverlayModuleConfig extends MediaOverlayModuleProperties {
  publication: Publication;
  settings: MediaOverlaySettings;
  api?: MediaOverlayModuleAPI;
}

interface MediaOverlayBeginEnd {
  begin?: number;
  end?: number;
}

/**
 * Where in the resource media overlay playback should start after navigation.
 * - element: the element the navigation targeted (bookmark, note, fragment).
 *   Playback starts at the first SMIL pair that contains or follows it.
 * - firstVisible: start at the first SMIL pair visible in the viewport.
 *   Used for positions without an element (e.g. progression), and as a
 *   fallback when element gives no match.
 * Without a match, playback starts at the beginning of the resource.
 */
export interface MediaOverlayStartTarget {
  element?: Element | null;
  firstVisible?: boolean;
}


export class MediaOverlayModule implements ReaderModule {
  private publication: Publication;
  navigator: IFrameNavigator;
  private audioElement: HTMLMediaElement;

  settings: MediaOverlaySettings;
  private properties: MediaOverlayModuleProperties;
  private play: HTMLLinkElement = HTMLUtilities.findElement(
    document,
    "#menu-button-play"
  );
  private pause: HTMLLinkElement = HTMLUtilities.findElement(
    document,
    "#menu-button-pause"
  );

  private currentAudioBegin: number | undefined;
  private currentAudioEnd: number | undefined;
  private currentLinks: Array<Link | undefined>;
  private currentLinkIndex = 0;
  private currentAudioUrl: string | undefined;
  private previousAudioUrl: string | undefined;
  private previousAudioEnd: number | undefined;
  private oncanplay: ((ev: Event) => void) | undefined;
  private mediaOverlayRoot: MediaOverlayNode | undefined;
  private mediaOverlayGenerator:
    | IterableIterator<MediaOverlayNode | undefined>
    | undefined;
  private mediaOverlayTextAudioPair: MediaOverlayNode | undefined;
  private pid: string | undefined = undefined;
  private __ontimeupdate = false;
  private audioContext: AudioContext = new ((window as any).AudioContext ||
    (window as any).webkitAudioContext)();
  private soundBuffers: Array<{ buffer: AudioBuffer; src: string }> = [];
  private source = this.audioContext.createBufferSource();
  private bufferedMode = false;
  private currentBufferedStartCtxTime?: number;
  private currentBufferedOffset: number = 0;
  private currentBufferedDuration: number = 0;
  private currentBufferedSrc?: string;
  private pendingStartTarget?: MediaOverlayStartTarget;
  // Set when the user has navigated while playback was stopped. The next
  // startReadAloud() then starts at the navigation target (currentAudioBegin)
  // instead of an audio position saved by the app.
  private navigatedWhileStopped = false;
  // Reading order index the module turned from on autoTurn. Distinguishes
  // the module's own page turn (continue past resources without audio)
  // from user navigation (stop playback in resources without audio).
  private autoTurnFromIndex?: number;
  private api?: MediaOverlayModuleAPI;

  public static create(config: MediaOverlayModuleConfig) {
    const mediaOverlay = new this(
      config.publication,
      config.settings,
      config as MediaOverlayModuleProperties
    );
    mediaOverlay.api = config.api;
    mediaOverlay.start();
    return mediaOverlay;
  }

  private constructor(
    publication: Publication,
    settings: MediaOverlaySettings,
    properties: MediaOverlayModuleProperties
  ) {
    this.publication = publication;
    this.settings = settings;
    this.properties = properties;
  }

  stop() {
    log.log("MediaOverlay module stop");
  }

  protected start() {
    log.log("MediaOverlay module start");
  }

  async initialize() {
    return new Promise<void>(async (resolve) => {
      await (document as any).fonts.ready;

      this.settings.setControls();
      this.settings.onSettingsChange(() => {
        this.audioElement.volume = this.settings.volume;
        this.audioElement.playbackRate = this.settings.rate;
      });
      resolve();
    });
  }

  async initializeResource(
    links: Array<Link | undefined>,
    startTarget?: MediaOverlayStartTarget
  ) {
    if (!this.bufferedMode) {
      // The first resource after startup restores the reading position; it
      // is not user navigation, so a saved audio position still applies.
      const hadResource = this.currentLinks !== undefined;
      this.currentLinks = links;
      this.currentLinkIndex = 0;
      this.pendingStartTarget = startTarget;
      const userNavigation = !this.consumeAutoTurn();
      if (userNavigation && hadResource && !this.settings.playing) {
        this.navigatedWhileStopped = true;
      }
      await this.playLink(userNavigation);
    }
  }

  /**
   * Turns to the next resource (autoTurn) and marks the turn as coming
   * from the module. Stops instead at the end of the publication.
   */
  private autoTurnToNextResource() {
    const current = this.navigator.currentResource();
    const last = this.navigator.publication.readingOrder.length - 1;
    if (this.audioElement) {
      this.audioElement.pause();
    }
    if (current === undefined || current >= last) {
      this.autoTurnFromIndex = undefined;
      void this.stopReadAloudAndNotify();
      return;
    }
    this.autoTurnFromIndex = current;
    this.navigator.nextResource();
  }

  /** Is the resource now loading the result of the module's own autoTurn? */
  private consumeAutoTurn(): boolean {
    const from = this.autoTurnFromIndex;
    this.autoTurnFromIndex = undefined;
    const current = this.navigator.currentResource();
    return from !== undefined && current !== undefined && current > from;
  }

  /** Stops playback and notifies the app if it was actually playing. */
  private async stopReadAloudAndNotify() {
    const wasPlaying = this.settings.playing;
    await this.stopReadAloud();
    if (wasPlaying) {
      this.api?.stopped?.();
    }
  }

  /**
   * @param userNavigation true when the resource was loaded by the user
   *   (table of contents, next/previous, bookmark etc.) and not by the
   *   module's own autoTurn. Resources without audio then stop playback
   *   instead of being skipped.
   */
  private async playLink(userNavigation: boolean = false) {
    // The start target only applies to the first link after navigation,
    // not to subsequent calls (next page in a spread, autoTurn etc.).
    const startTarget = this.pendingStartTarget;
    this.pendingStartTarget = undefined;
    let link = this.currentLinks[this.currentLinkIndex];
    if (link?.Properties?.MediaOverlay) {
      // Detach time tracking from the previous resource (timeupdate listener
      // and requestAnimationFrame loop). Otherwise trackCurrentTime() treats
      // currentTime=0 on audio source change as a rewind and jumps to the
      // first pair of the resource instead of the chosen start target.
      // playClip() re-attaches tracking after play().
      this.ensureOnTimeUpdate(true, false);
      if (userNavigation && this.audioElement && !this.audioElement.paused) {
        // On user navigation we must seek to the new start target. If audio
        // is still playing (same audio file, e.g. a bookmark in the same
        // resource), playClip() could otherwise treat playback as contiguous
        // and continue where it was. Pausing forces a seek in playClip().
        this.audioElement.pause();
      }
      const moUrl = link.Properties?.MediaOverlay;

      const moUrlObjFull = new URL(moUrl, this.publication.manifestUrl);
      const moUrlFull = moUrlObjFull.toString();

      let response: Response;
      try {
        response = await fetch(moUrlFull, this.navigator.requestConfig);
      } catch (e) {
        console.error(e, moUrlFull);
        return;
      }
      if (!response.ok) {
        log.log("BAD RESPONSE?!");
      }

      let moJson: any | undefined;
      try {
        moJson = await response.json();
      } catch (e) {
        console.error(e);
      }
      if (!moJson) {
        log.log("## moJson" + moJson);
        return;
      }

      link.MediaOverlays = TaJsonDeserialize<MediaOverlayNode>(
        moJson,
        MediaOverlayNode
      );
      link.MediaOverlays.initialized = true;

      const href = link.HrefDecoded || link.Href;
      const hrefUrlObj = new URL("https://dita.digital/" + href);
      const textHref = hrefUrlObj.pathname.substring(1);

      const startFragmentId = this.findStartFragmentId(
        textHref,
        link.MediaOverlays,
        startTarget
      );
      log.log("playLink() startFragmentId: " + startFragmentId);

      await this.playMediaOverlays(
        textHref,
        link.MediaOverlays,
        startFragmentId ? [startFragmentId] : undefined
      );
    } else {
      if (this.audioElement) {
        this.audioElement.pause();
      }
      if (this.currentLinks.length > 1 && this.currentLinkIndex === 0) {
        this.currentLinkIndex++;
        await this.playLink(userNavigation);
      } else {
        if (
          this.settings.autoTurn &&
          this.settings.playing &&
          !userNavigation
        ) {
          // Playback turned here by itself: skip past the resource without audio.
          this.autoTurnToNextResource();
        } else {
          // The user navigated here (or autoTurn is off): stay and stop.
          await this.stopReadAloudAndNotify();
        }
      }
    }
  }

  // function that extracts audio paths in currentLinks and adds to
  // audioContext buffer to be played
  private async loadAudioContext(link) {
    if (this.currentLinks.length > 0) {
      if (link?.Properties?.MediaOverlay) {
        try {
          const moUrl = link.Properties?.MediaOverlay;
          const manifestUrl = new URL(moUrl, this.publication.manifestUrl);
          const manifestUrlFull = manifestUrl.toString();
          const response = await fetch(
            manifestUrlFull,
            this.navigator.requestConfig
          );
          if (!response.ok) {
            log.warn(
              "Failed to fetch MO JSON:",
              manifestUrlFull,
              response.status
            );
            return;
          }
          const moJson = await response.json();
          const audioPath = moJson?.narration?.[0]?.narration?.[0]?.audio;
          if (!audioPath) {
            log.warn("No audio path found in MO JSON for link", link);
            return;
          }
          const audioUrl = new URL(
            audioPath.split("#")[0],
            this.publication.manifestUrl
          );
          const audioPathFull = audioUrl.toString();
          const audioResponse = await fetch(
            audioPathFull,
            this.navigator.requestConfig
          );
          if (!audioResponse.ok) {
            log.warn(
              "Failed to fetch audio:",
              audioPathFull,
              audioResponse.status
            );
            return;
          }
          const arrayBuffer = await audioResponse.arrayBuffer();
          // Ensure context is running before decode/play on iOS
          if (this.audioContext.state !== "running") {
            try {
              await this.audioContext.resume();
            } catch {
              /* ignore */
            }
          }
          const audioBuffer = await this.audioContext.decodeAudioData(arrayBuffer);
          this.soundBuffers.push({ buffer: audioBuffer, src: audioPathFull });
        } catch (e) {
          log.warn("Error loading buffered audio:", e);
        }
      }
    }
  }

  async onEndedAction() {
    return new Promise<void>(async (resolve) => {
      if (!this.settings.playing) {
        return resolve();
      }
      if (this.currentLinks.length > 1 && this.currentLinkIndex === 0) {
        this.currentLinkIndex++;
        await this.loadAudioContext(this.currentLinks[this.currentLinkIndex]);
        if (this.soundBuffers.length > 0) {
          const nextBuffer = this.soundBuffers.shift() as {
            buffer: AudioBuffer;
            src: string;
          };
          this.currentBufferedOffset = 0;
          await this.playBufferedReadAloud(nextBuffer);
        }
        resolve();
      } else {
        if (this.settings.autoTurn && this.settings.playing) {
          this.soundBuffers = [];
          await this.navigator.nextResourceAsync();
          this.currentLinkIndex = 0;
          this.currentLinks = this.navigator.currentLink();
          await this.startBufferedReadAloud();
          resolve();
        } else {
          resolve();
        }
      }
    });
  }

  async playBufferedReadAloud(
    entry: { buffer: AudioBuffer; src: string },
    startOffset?: number
  ) {
    return new Promise<void>(async (resolve) => {
      this.settings.playing = true;
      // On iOS Safari, resume the context on user gesture initiated path
      if (this.audioContext.state !== "running") {
        try {
          await this.audioContext.resume();
        } catch {
          /* ignore */
        }
      }
      this.source = this.audioContext.createBufferSource();
      this.source.buffer = entry.buffer;
      this.source.connect(this.audioContext.destination);
      this.currentBufferedSrc = entry.src;
      this.currentBufferedDuration = entry.buffer.duration;
      if (typeof startOffset === "number") {
        this.currentBufferedOffset = Math.max(
          0,
          Math.min(startOffset, this.currentBufferedDuration)
        );
      }
      this.currentBufferedStartCtxTime = this.audioContext.currentTime;
      try {
        this.source.start(0, this.currentBufferedOffset);
      } catch {
        try {
          this.source.start();
        } catch {
          /* ignore */
        }
      }

      this.source.onended = async () => {
        await this.onEndedAction();
        resolve();
      };
    });
  }

  async startBufferedReadAloud(startTime?: number) {
    this.bufferedMode = true;
    if (this.navigator.rights.enableMediaOverlays) {
      this.settings.playing = true;
      this.soundBuffers = [];
      this.currentLinkIndex = 0;
      this.currentLinks = this.navigator.currentLink();
      await this.loadAudioContext(this.currentLinks[this.currentLinkIndex]);
      if (this.soundBuffers.length > 0) {
        const next = this.soundBuffers.shift() as {
          buffer: AudioBuffer;
          src: string;
        };
        await this.playBufferedReadAloud(next, startTime);
      } else {
        if (this.settings.autoTurn && this.settings.playing) {
          this.soundBuffers = [];
          await this.navigator.nextResourceAsync();
          this.currentLinkIndex = 0;
          this.currentLinks = this.navigator.currentLink();
          await this.startBufferedReadAloud(startTime);
        }
      }
    }
  }

  stopBufferedReadAloud() {
    this.settings.playing = false;
    this.soundBuffers = [];
    if (this.source) {
      try {
        this.source.stop();
      } catch {
        /* ignore */
      }
      try {
        this.source.disconnect();
      } catch {
        /* ignore */
      }
    }
  }

  async skipToNextBufferedReadAloud() {
    this.source.stop();
    this.source.disconnect();
    this.soundBuffers = [];
    await this.navigator.nextResourceAsync();
    this.currentLinkIndex = 0;
    this.currentLinks = this.navigator.currentLink();
    await this.startBufferedReadAloud();
  }

  async skipToPreviousBufferedReadAloud() {
    this.source.stop();
    this.source.disconnect();
    this.soundBuffers = [];
    await this.navigator.previousResourceAsync();
    this.currentLinkIndex = 0;
    this.currentLinks = this.navigator.currentLink();
    await this.startBufferedReadAloud();
  }

  // Seek within current buffered audio (seconds). Negative for backward.
  async seekBufferedBy(deltaSeconds: number) {
    const now = this.audioContext.currentTime;
    const elapsed =
      this.currentBufferedStartCtxTime !== undefined
        ? now - this.currentBufferedStartCtxTime
        : 0;
    const currentPos = Math.min(
      this.currentBufferedDuration,
      this.currentBufferedOffset + Math.max(0, elapsed)
    );
    let newOffset = currentPos + deltaSeconds;
    newOffset = Math.max(0, Math.min(this.currentBufferedDuration, newOffset));
    try {
      this.source.stop();
    } catch {
      /* ignore */
    }
    try {
      this.source.disconnect();
    } catch {
      /* ignore */
    }
    const buffer = this.source.buffer as AudioBuffer;
    const src = this.currentBufferedSrc || "";
    if (!buffer) return;
    this.currentBufferedOffset = newOffset;
    await this.playBufferedReadAloud({ buffer, src }, newOffset);
  }

  // Expose current buffered playback state for persistence
  getBufferedState(): { position: number; src: string } | undefined {
    if (!this.currentBufferedSrc) return undefined;
    const now = this.audioContext.currentTime;
    const elapsed =
      this.currentBufferedStartCtxTime !== undefined
        ? now - this.currentBufferedStartCtxTime
        : 0;
    const position = Math.min(
      this.currentBufferedDuration,
      this.currentBufferedOffset + Math.max(0, elapsed)
    );
    return { position, src: this.currentBufferedSrc };
  }

  /**
   * Seeks deltaSeconds (negative = backward) in the read-aloud audio of the
   * current resource, across SMIL pairs. Works both for one audio file with
   * clipBegin/clipEnd and for one audio file per pair. Seeking before the
   * first pair stops at the start of the resource; seeking past the last
   * pair goes to its end, so normal end handling (autoTurn/stop) takes over.
   * Calls are serialized so repeated clicks add up.
   */
  seekReadAloudBy(deltaSeconds: number): Promise<void> {
    this.seekQueue = this.seekQueue
      .then(() =>
        this.bufferedMode
          ? this.seekBufferedBy(deltaSeconds)
          : this.doSeekReadAloudBy(deltaSeconds)
      )
      .catch((e) => log.error("seekReadAloudBy failed", e));
    return this.seekQueue;
  }

  private seekQueue: Promise<void> = Promise.resolve();
  private audioDurationCache = new Map<string, number>();

  private async doSeekReadAloudBy(deltaSeconds: number) {
    const audio = this.audioElement;
    const current = this.mediaOverlayTextAudioPair;
    const root = this.mediaOverlayRoot;
    if (!audio) {
      return;
    }
    const pairs =
      current && root ? this.pairsInSameDocument(root, current) : [];
    let index = current ? pairs.indexOf(current) : -1;
    if (!current || index < 0) {
      // No SMIL context: plain seek within the current audio file.
      audio.currentTime = Math.max(0, audio.currentTime + deltaSeconds);
      return;
    }

    // Offset relative to the start of the current pair.
    const currentBegin = this.getBeginEndFromNode(current).begin ?? 0;
    let offset = audio.currentTime - currentBegin + deltaSeconds;

    if (offset < 0) {
      while (offset < 0 && index > 0) {
        index--;
        const duration = await this.getPairDuration(pairs[index]);
        if (duration === undefined) {
          offset = 0;
          break;
        }
        offset += duration;
      }
      offset = Math.max(0, offset);
    } else {
      while (true) {
        const duration = await this.getPairDuration(pairs[index]);
        if (duration === undefined) {
          break; // Unknown length: seek inside this pair, the player clamps.
        }
        if (offset < duration) {
          break;
        }
        if (index === pairs.length - 1) {
          offset = duration; // End of the resource.
          break;
        }
        offset -= duration;
        index++;
      }
    }

    await this.seekToPair(pairs[index], offset);
  }

  /** All leaf pairs with audio whose text is in the same document as pair. */
  private pairsInSameDocument(
    root: MediaOverlayNode,
    pair: MediaOverlayNode
  ): MediaOverlayNode[] {
    const textPath = (mo: MediaOverlayNode) =>
      mo.Text ? new URL("https://dita.digital/" + mo.Text).pathname : "";
    const path = textPath(pair);
    const pairs: MediaOverlayNode[] = [];
    for (const mo of this.textAudioPairGenerator(root)) {
      if (mo?.Audio && textPath(mo) === path) {
        pairs.push(mo);
      }
    }
    return pairs;
  }

  /** Length in seconds of the audio clip of a pair, if it can be found. */
  private async getPairDuration(
    mo: MediaOverlayNode
  ): Promise<number | undefined> {
    const beginEnd = this.getBeginEndFromNode(mo);
    const begin = beginEnd.begin ?? 0;
    // The backend writes "#t=0,0" for audio without clipBegin/clipEnd (one
    // file per pair), so an end that is not after begin means "to the end of
    // the file".
    if (beginEnd.end !== undefined && beginEnd.end > begin) {
      return beginEnd.end - begin;
    }
    const fileDuration = await this.getAudioDuration(this.getUrlNoQuery(mo));
    return fileDuration === undefined ? undefined : fileDuration - begin;
  }

  /** Length of an audio file, read from its metadata (cached). */
  private getAudioDuration(url: string): Promise<number | undefined> {
    if (
      url === this.currentAudioUrl &&
      this.audioElement &&
      isFinite(this.audioElement.duration)
    ) {
      return Promise.resolve(this.audioElement.duration);
    }
    const cached = this.audioDurationCache.get(url);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }
    return new Promise((resolve) => {
      const probe = new Audio();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (duration: number | undefined) => {
        if (timer === undefined) {
          return;
        }
        clearTimeout(timer);
        timer = undefined;
        probe.removeAttribute("src");
        probe.load();
        if (duration !== undefined) {
          this.audioDurationCache.set(url, duration);
        }
        resolve(duration);
      };
      timer = setTimeout(() => done(undefined), 5000);
      probe.preload = "metadata";
      probe.addEventListener("loadedmetadata", () =>
        done(isFinite(probe.duration) ? probe.duration : undefined)
      );
      probe.addEventListener("error", () => done(undefined));
      probe.src = url;
    });
  }

  /** Moves playback to offset seconds into pair, keeping SMIL state in sync. */
  private async seekToPair(pair: MediaOverlayNode, offset: number) {
    const beginEnd = this.getBeginEndFromNode(pair);
    const fileTime = (beginEnd.begin ?? 0) + offset;

    // Position the generator at the pair, so that the next pair after it
    // follows (mediaOverlaysNext()).
    if (this.mediaOverlayRoot) {
      this.mediaOverlayGenerator = this.textAudioPairGenerator(
        this.mediaOverlayRoot
      );
      while (true) {
        const next = this.mediaOverlayGenerator.next();
        if (next.done || next.value === pair) {
          break;
        }
      }
    }

    if (this.getUrlNoQuery(pair) === this.currentAudioUrl) {
      // Same audio file: set the state before seeking, so that
      // trackCurrentTime() does not see the new time as a jump out of the
      // pair and move to the start of a pair.
      this.mediaOverlayTextAudioPair = pair;
      this.currentAudioBegin = beginEnd.begin;
      this.currentAudioEnd = beginEnd.end;
      this.audioElement.currentTime = fileTime;
    } else {
      // Another audio file: detach time tracking while the new file loads
      // (currentTime is 0 meanwhile, which would look like a rewind).
      // playClip() attaches it again after play().
      this.ensureOnTimeUpdate(true, false);
      await this.playMediaOverlaysAudio(pair, fileTime, beginEnd.end, true);
    }
    this.mediaOverlayHighlight(this.pairFragmentId(pair));
  }

  private pairFragmentId(pair: MediaOverlayNode): string | undefined {
    if (!pair.Text) {
      return undefined;
    }
    return pair.Text.substring(pair.Text.lastIndexOf("#") + 1);
  }

  async startReadAloud(startTime?: number) {
    this.bufferedMode = false;
    if (this.navigator.rights.enableMediaOverlays) {
      this.settings.playing = true;
      if (
        this.audioElement &&
        this.currentLinks[this.currentLinkIndex]?.Properties?.MediaOverlay
      ) {
        log.log("startReadAloud(): audioElement finnes");
        if (this.navigatedWhileStopped) {
          // The user has navigated since playback stopped: start at the
          // target (set by playLink()), not at the saved position.
          log.log(
            "startReadAloud(): ignoring startTime after navigation",
            startTime
          );
        } else if (startTime) {
          this.currentAudioBegin = startTime;
        }
        const timeToSeekTo = this.currentAudioBegin
          ? this.currentAudioBegin
          : 0;
        this.audioElement.load();
        this.audioElement.currentTime = timeToSeekTo;
        log.log("startReadAloud() currentTime = ", timeToSeekTo);
        await this.audioElement.play();
        this.ensureOnTimeUpdate(false, true);
        this.audioElement.volume = this.settings.volume;
        this.audioElement.playbackRate = this.settings.rate;
        this.navigatedWhileStopped = false;
      } else {
        log.log("startReadAloud(): audioElement finnes ikke");
        if (this.currentLinks.length > 1 && this.currentLinkIndex === 0) {
          this.currentLinkIndex++;
          log.log("startReadAloud(): kaller playLink()");
          await this.playLink();
        } else {
          if (this.settings.autoTurn && this.settings.playing) {
            this.autoTurnToNextResource();
          } else {
            await this.stopReadAloudAndNotify();
          }
        }
      }
      if (this.play) this.play.style.display = "none";
      if (this.pause) this.pause.style.removeProperty("display");
    }
  }

  async stopReadAloud() {
    if (this.navigator.rights.enableMediaOverlays) {
      this.settings.playing = false;

      if (this.audioElement) this.audioElement.pause();
      this.ensureOnTimeUpdate(true, false);

      if (this.play) this.play.style.removeProperty("display");
      if (this.pause) this.pause.style.display = "none";
    }
  }
  pauseReadAloud() {
    if (this.navigator.rights.enableMediaOverlays) {
      this.settings.playing = false;
      if (this.audioElement) this.audioElement.pause();
      if (this.play) this.play.style.removeProperty("display");
      if (this.pause) this.pause.style.display = "none";
    }
  }
  async resumeReadAloud() {
    if (this.navigator.rights.enableMediaOverlays) {
      this.settings.playing = true;
      await this.audioElement.play();
      // Tracking may be detached if the user seeked to another audio file
      // while paused (seekToPair()).
      this.ensureOnTimeUpdate(false, true);
      if (this.play) this.play.style.display = "none";
      if (this.pause) this.pause.style.removeProperty("display");
    }
  }

  private getUrlNoQuery(mo: MediaOverlayNode): string {
    const urlObjFull = new URL(mo.Audio, this.publication.manifestUrl);
    const urlFull = urlObjFull.toString();

    const urlObjNoQuery = new URL(urlFull);
    urlObjNoQuery.hash = "";
    urlObjNoQuery.search = "";
    return urlObjNoQuery.toString();
  }

  private getBeginEndFromNode(mo: MediaOverlayNode): MediaOverlayBeginEnd {
    let ret: MediaOverlayBeginEnd = {};
    if (!mo.Audio) {
      return ret;
    }
    const urlObjFull = new URL(mo.Audio, this.publication.manifestUrl);
    //const urlFull = urlObjFull.toString();
    if (urlObjFull.hash) {
      const matches = urlObjFull.hash.match(/t=([0-9.]+)(,([0-9.]+))?/);
      if (matches && matches.length >= 1) {
        const b = matches[1];
        try {
          ret.begin = parseFloat(b);
        } catch (err) {
          log.error(err);
        }
        if (matches.length >= 3) {
          const e = matches[3];
          try {
            ret.end = parseFloat(e);
          } catch (err) {
            log.error(err);
          }
        }
      }
    }
    return ret;
  }

  /**
   * Finds the id (as written in the SMIL) of the text/audio pair playback
   * should start at, given a start target from navigation. Returns undefined
   * when there is no target or no match (=> start of the resource).
   */
  private findStartFragmentId(
    textHref: string,
    rootMo: MediaOverlayNode,
    startTarget: MediaOverlayStartTarget | undefined
  ): string | undefined {
    if (!startTarget || (!startTarget.element && !startTarget.firstVisible)) {
      return undefined;
    }
    const iframe = this.navigator.iframes[this.currentLinkIndex];
    const doc = iframe?.contentDocument;
    if (!doc) {
      return undefined;
    }

    // All leaf pairs in the SMIL that point into this document, in SMIL order
    // (in practice document order), paired with their DOM element.
    const candidates: Array<{ id: string; element: Element }> = [];
    const seen = new Set<string>();
    const generator = this.textAudioPairGenerator(rootMo);
    for (let r = generator.next(); !r.done; r = generator.next()) {
      const node = r.value;
      if (!node?.Text || !node.Audio) continue;
      const textUrl = new URL("https://dita.digital/" + node.Text);
      if (textUrl.pathname.substring(1) !== textHref || !textUrl.hash) {
        continue;
      }
      // The raw id is used with findDepthFirstTextAudioPair(), which compares
      // against the undecoded hash; the decoded id is used with the DOM.
      const id = textUrl.hash.substring(1);
      if (seen.has(id)) continue;
      seen.add(id);
      let element: Element | null = null;
      try {
        element = doc.getElementById(decodeURIComponent(id));
      } catch {
        element = doc.getElementById(id);
      }
      if (element) {
        candidates.push({ id, element });
      }
    }
    if (candidates.length === 0) {
      return undefined;
    }

    // 1) First pair that contains, equals or follows the target element.
    const target = startTarget.element;
    if (target) {
      for (const c of candidates) {
        if (
          c.element === target ||
          c.element.contains(target) ||
          target.compareDocumentPosition(c.element) &
            Node.DOCUMENT_POSITION_FOLLOWING
        ) {
          return c.id;
        }
      }
    }

    // 2) First pair visible in the viewport. The view has already been
    //    scrolled to the target, so this is also a good fallback for 1).
    const win = doc.defaultView;
    if (win) {
      const frameRect = iframe.getBoundingClientRect();
      for (const c of candidates) {
        if (this.isElementVisible(c.element, win, frameRect)) {
          return c.id;
        }
      }
    }
    return undefined;
  }

  private isElementVisible(
    element: Element,
    win: Window,
    frameRect: DOMRect
  ): boolean {
    const r = element.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) {
      return false;
    }
    // Within the iframe's own viewport (paginated mode scrolls inside the iframe).
    if (
      r.bottom <= 0 ||
      r.top >= win.innerHeight ||
      r.right <= 0 ||
      r.left >= win.innerWidth
    ) {
      return false;
    }
    // Within the main window (scroll mode: the iframe is tall and scrolls in
    // the parent).
    const top = frameRect.top + r.top;
    const bottom = frameRect.top + r.bottom;
    const left = frameRect.left + r.left;
    const right = frameRect.left + r.right;
    return (
      bottom > 0 &&
      top < window.innerHeight &&
      right > 0 &&
      left < window.innerWidth
    );
  }

  findDepthFirstTextAudioPair(
    textHref: string,
    mo: MediaOverlayNode,
    textFragmentIDChain: Array<string | null> | undefined
  ): MediaOverlayNode | undefined | null {
    log.log("findDepthFirstTextAudioPair()");

    let isTextUrlMatch: boolean | undefined;
    let isFragmentIDMatch: boolean | undefined;
    if (mo.Text) {
      const hrefUrlObj = new URL("https://dita.digital/" + mo.Text);
      if (hrefUrlObj.pathname.substring(1) === textHref) {
        isTextUrlMatch = true;
        if (hrefUrlObj.hash && textFragmentIDChain) {
          isFragmentIDMatch = false;
          const id = hrefUrlObj.hash.substring(1);
          for (const frag of textFragmentIDChain) {
            if (frag === id) {
              isFragmentIDMatch = true;
              break;
            }
          }
        }
      } else {
        isTextUrlMatch = false;
      }
    }

    log.log("isFragmentIDMatch: " + isFragmentIDMatch);
    log.log("isTextUrlMatch: " + isTextUrlMatch);
    if (!mo.Children || !mo.Children.length) {
      log.log("findDepthFirstTextAudioPair() - leaf text/audio pair");
      if (!isTextUrlMatch) {
        log.log("findDepthFirstTextAudioPair() - leaf - !isTextUrlMatch");
        return undefined;
      }
      if (isFragmentIDMatch || (isTextUrlMatch && !textFragmentIDChain)) {
        log.log(
          "findDepthFirstTextAudioPair() - leaf - isFragmentIDMatch || (isTextUrlMatch && !textFragmentIDChain"
        );
        return mo;
      }
      return undefined;
    }
    const textFragmentIDChainOriginal = textFragmentIDChain;
    let frags = textFragmentIDChain;
    for (const child of mo.Children) {
      log.log("findDepthFirstTextAudioPair() - child");
      log.log(JSON.stringify(child));
      const match = this.findDepthFirstTextAudioPair(textHref, child, frags);
      if (match === null) {
        log.log("findDepthFirstTextAudioPair() - child - match null (skip)");
        frags = undefined;
      }
      if (match) {
        log.log("findDepthFirstTextAudioPair() - child - match");
        log.log(JSON.stringify(match));
        return match;
      }
    }
    if (isFragmentIDMatch) {
      log.log("findDepthFirstTextAudioPair() - post isFragmentIDMatch");
      const match = this.findDepthFirstTextAudioPair(textHref, mo, undefined);
      if (match) {
        log.log(
          "findDepthFirstTextAudioPair() - post isFragmentIDMatch - match"
        );
        log.log(JSON.stringify(match));
        return match;
      } else {
        return match;
      }
    }
    if (textFragmentIDChainOriginal && !frags) {
      return null;
    }
    return undefined;
  }

  myReq;
  trackCurrentTime() {
    cancelAnimationFrame(this.myReq);
    if (this.mediaOverlayTextAudioPair) {
      try {
        const beginEnd = this.getBeginEndFromNode(
          this.mediaOverlayTextAudioPair
        );
        if (
          beginEnd.begin &&
          this.audioElement.currentTime < beginEnd.begin - 0.05 &&
          !(
            this.currentAudioEnd &&
            this.audioElement.currentTime >= this.currentAudioEnd - 0.05
          )
        ) {
          // Rewind: Restart generator
          if (this.mediaOverlayRoot) {
            this.mediaOverlayGenerator = this.textAudioPairGenerator(
              this.mediaOverlayRoot
            );
          }
          this.mediaOverlaysNext(this.audioElement.currentTime);
        } else if (
          this.currentAudioEnd &&
          this.audioElement.currentTime >= this.currentAudioEnd
        ) {
          log.log("ontimeupdate - mediaOverlaysNext()");
          this.mediaOverlaysNext(this.audioElement.currentTime);
        }
        const match_i = this.mediaOverlayTextAudioPair.Text.lastIndexOf("#");
        const match_id = this.mediaOverlayTextAudioPair.Text.substring(
          match_i + 1
        );

        this.mediaOverlayHighlight(match_id);

        this.myReq = requestAnimationFrame(this.trackCurrentTime.bind(this));
      } catch (e) { }
    }
  }

  mediaOverlaysNext(currentTime: number) {
    log.log("mediaOverlaysNext(), currentTime=", currentTime);
    if (this.mediaOverlayRoot && this.mediaOverlayTextAudioPair) {
      // find next text audio pair where pair.end > currentTime
      let nextTextAudioPair: MediaOverlayNode | undefined;
      while (true) {
        nextTextAudioPair = (
          this.mediaOverlayGenerator as IterableIterator<MediaOverlayNode>
        ).next().value;
        if (!nextTextAudioPair) {
          break;
        }
        let beginEnd = this.getBeginEndFromNode(nextTextAudioPair);
        if (!beginEnd.end || beginEnd.end > currentTime) {
          break;
        }
      }
      if (!nextTextAudioPair) {
        log.log("mediaOverlaysNext() - navLeftOrRight()");
        this.mediaOverlaysStop();

        if (this.currentLinks.length > 1 && this.currentLinkIndex === 0) {
          this.currentLinkIndex++;
          this.playLink();
        } else {
          this.audioElement.pause();
          if (this.settings.autoTurn && this.settings.playing) {
            this.audioElement.pause();
            this.autoTurnToNextResource();
          } else {
            this.stopReadAloudAndNotify();
          }
        }
      } else {
        let switchDoc = false;
        if (this.mediaOverlayTextAudioPair.Text && nextTextAudioPair.Text) {
          const hrefUrlObj1 = new URL(
            "https://dita.digital/" + this.mediaOverlayTextAudioPair.Text
          );
          const hrefUrlObj2 = new URL(
            "https://dita.digital/" + nextTextAudioPair.Text
          );
          if (hrefUrlObj1.pathname !== hrefUrlObj2.pathname) {
            log.log(
              "mediaOverlaysNext() SWITCH! " +
              hrefUrlObj1.pathname +
              " != " +
              hrefUrlObj2.pathname
            );
            switchDoc = true;
          }
        }
        if (switchDoc) {
          this.mediaOverlaysStop();
        } else {
          log.log("mediaOverlaysNext() - playMediaOverlaysAudio()");
          setTimeout(async () => {
            await this.playMediaOverlaysAudio(
              nextTextAudioPair as MediaOverlayNode,
              undefined,
              undefined,
              true
            );
          }, 0);
        }
      }
    } else {
      log.log("mediaOverlaysNext() - navLeftOrRight() 2");
      this.mediaOverlaysStop();

      if (this.currentLinks.length > 1 && this.currentLinkIndex === 0) {
        this.currentLinkIndex++;
        this.playLink();
      } else {
        this.audioElement.pause();
        if (this.settings.autoTurn && this.settings.playing) {
          this.audioElement.pause();
          this.autoTurnToNextResource();
        } else {
          this.stopReadAloudAndNotify();
        }
      }
    }
  }

  mediaOverlaysStop() {
    log.log("mediaOverlaysStop()");

    this.mediaOverlaysPause();

    this.mediaOverlayRoot = undefined;
    this.mediaOverlayGenerator = undefined;
    this.mediaOverlayTextAudioPair = undefined;
  }
  mediaOverlaysPause() {
    log.log("mediaOverlaysPause()");

    this.mediaOverlayHighlight(undefined);

    if (this.audioElement) {
      this.audioElement.pause();
    }
  }

  // generator function to yield all elements in the mo tree
  *textAudioPairGenerator(
    mo: MediaOverlayNode
  ): IterableIterator<MediaOverlayNode | undefined> {
    if (!mo.hasOwnProperty("Children") || !mo.Children.length) {
      yield mo;
    } else {
      for (const child of mo.Children) {
        yield* this.textAudioPairGenerator(child);
      }
    }
  }

  async playMediaOverlaysAudio(
    moTextAudioPair: MediaOverlayNode,
    begin: number | undefined,
    end: number | undefined,
    seamless: boolean = false
  ) {
    log.log("playMediaOverlaysAudio()");
    this.mediaOverlayTextAudioPair = moTextAudioPair;

    if (!moTextAudioPair.Audio) {
      return; // TODO TTS
    }

    this.previousAudioEnd = this.currentAudioEnd;
    const hasBegin = typeof begin !== "undefined";
    const hasEnd = typeof end !== "undefined";
    if (!hasBegin && !hasEnd) {
      let beginEnd: MediaOverlayBeginEnd =
        this.getBeginEndFromNode(moTextAudioPair);
      this.currentAudioBegin = beginEnd.begin;
      this.currentAudioEnd = beginEnd.end;
    } else {
      this.currentAudioBegin = begin;
      this.currentAudioEnd = end;
    }
    let urlNoQuery = this.getUrlNoQuery(moTextAudioPair);

    log.log(
      `playMediaOverlaysAudio() [${urlNoQuery}] => [${this.currentAudioBegin}-${this.currentAudioEnd}]`
    );

    const playClip = async (initial: boolean) => {
      if (!this.audioElement) {
        return;
      }
      const timeToSeekTo = this.currentAudioBegin ? this.currentAudioBegin : 0;

      if (initial || this.audioElement.paused) {
        if (
          (initial && !timeToSeekTo) ||
          this.audioElement.currentTime === timeToSeekTo
        ) {
          log.log(
            "playMediaOverlaysAudio() - playClip() - _currentAudioElement.play()"
          );
          this.ensureOnTimeUpdate(false, false);
          this.audioElement.playbackRate = this.settings.rate;
          this.audioElement.volume = this.settings.volume;
          if (this.settings.playing) {
            let self = this;
            function checkReady() {
              if (!self.settings.resourceReady) {
                setTimeout(checkReady, 200);
              } else {
                /* do something */
                setTimeout(async () => {
                  try {
                    await self.audioElement.play();
                    self.ensureOnTimeUpdate(false, true);
                  } catch (error) {
                    log.error(
                      "Media overlay audio playback failed",
                      self.currentAudioUrl,
                      error
                    );
                  }
                }, seamless ? 0 : self.settings.wait * 1000);
              }
            }
            checkReady();
          }
        } else {
          log.log("playMediaOverlaysAudio() - playClip() - ontimeupdateSeeked");
          const ontimeupdateSeeked = async (_ev: Event) => {
            this.audioElement.removeEventListener(
              "timeupdate",
              ontimeupdateSeeked
            );

            log.log(
              "playMediaOverlaysAudio() - playClip() - ontimeupdateSeeked - .play()"
            );
            this.ensureOnTimeUpdate(false, false);
            if (this.audioElement) {
              this.audioElement.playbackRate = this.settings.rate;
              this.audioElement.volume = this.settings.volume;
              if (this.settings.playing) {
                let self = this;
                function checkReady() {
                  if (!self.settings.resourceReady) {
                    setTimeout(checkReady, 200);
                  } else {
                    /* do something */
                    setTimeout(async () => {
                      try {
                        await self.audioElement.play();
                        self.ensureOnTimeUpdate(false, true);
                      } catch (error) {
                        log.error(
                          "Media overlay audio playback failed",
                          self.currentAudioUrl,
                          error
                        );
                      }
                    }, seamless ? 0 : self.settings.wait * 1000);
                  }
                }
                checkReady();
              }
            }
          };
          this.audioElement.addEventListener("timeupdate", ontimeupdateSeeked);
          this.audioElement.currentTime = timeToSeekTo;
        }
      } else {
        const contiguous =
          this.previousAudioUrl === this.currentAudioUrl &&
          typeof this.previousAudioEnd !== "undefined" &&
          Math.abs(this.previousAudioEnd - this.audioElement.currentTime) <= 2;
        // Audio is already playing: make sure tracking is attached
        // (playLink() may have detached it on navigation within the same
        // audio file).
        this.ensureOnTimeUpdate(false, true);
        if (contiguous) {
          log.log("playMediaOverlaysAudio() - playClip() - ensureOnTimeUpdate");
        } else {
          log.log(
            "playMediaOverlaysAudio() - playClip() - currentTime = timeToSeekTo"
          );
          this.audioElement.currentTime = timeToSeekTo;
        }
      }
    };

    this.previousAudioUrl = this.currentAudioUrl;
    if (!this.currentAudioUrl || urlNoQuery !== this.currentAudioUrl) {
      this.currentAudioUrl = urlNoQuery;
      log.log(
        "playMediaOverlaysAudio() - RESET: " +
        this.previousAudioUrl +
        " => " +
        this.currentAudioUrl
      );

      this.audioElement = document.getElementById(
        "AUDIO_MO_ID"
      ) as HTMLAudioElement;

      if (this.audioElement) {
        // Gjenbruk audio-elementet ved bytte av lydfil. Et nyopprettet
        // element er ikke "ulåst" av brukerens klikk (iOS Safari), så
        // play() midt i en SMIL-sekvens kan ellers bli blokkert.
        this.audioElement.pause();
      } else {
        this.audioElement = document.createElement("audio");
        this.audioElement.setAttribute("style", "display: none");
        this.audioElement.setAttribute("id", "AUDIO_MO_ID");
        this.audioElement.setAttribute("role", "media-overlays");

        document.body.appendChild(this.audioElement);

        this.audioElement.addEventListener("error", (ev) => {
          log.log(
            "-1) error: " +
            (this.currentAudioUrl !== (ev.currentTarget as HTMLAudioElement).src
              ? this.currentAudioUrl + " -- "
              : "") +
            (ev.currentTarget as HTMLAudioElement).src.substring(
              (ev.currentTarget as HTMLAudioElement).src.lastIndexOf("/")
            )
          );

          if (this.audioElement && this.audioElement.error) {
            // 1 === MEDIA_ERR_ABORTED
            // 2 === MEDIA_ERR_NETWORK
            // 3 === MEDIA_ERR_DECODE
            // 4 === MEDIA_ERR_SRC_NOT_SUPPORTED
            log.log(this.audioElement.error.code);
            log.log(this.audioElement.error.message);
          }
        });

        this.audioElement.addEventListener("ended", async (_ev: Event) => {
          log.log("onended");
          if (this.mediaOverlayRoot && this.mediaOverlayTextAudioPair) {
            // SMIL-en kan ha egen lydfil per par (uten clipBegin/clipEnd);
            // slutt på lydfilen betyr da neste par, ikke neste kapittel.
            // mediaOverlaysNext() faller selv tilbake til neste ressurs
            // eller stopp når SMIL-en er uttømt.
            this.mediaOverlaysNext(0);
          } else if (
            this.currentLinks.length > 1 &&
            this.currentLinkIndex === 0
          ) {
            this.currentLinkIndex++;
            await this.playLink();
          } else {
            if (this.settings.autoTurn && this.settings.playing) {
              this.audioElement.pause();
              this.autoTurnToNextResource();
            } else {
              this.stopReadAloudAndNotify();
            }
          }
        });
      }
      this.audioElement.volume = this.settings.volume;
      this.audioElement.playbackRate = this.settings.rate;

      if (this.oncanplay) {
        this.audioElement.removeEventListener(
          "canplay",
          this.oncanplay
        );
      }
      // Start as soon as playback is possible. Firefox may remain at
      // HAVE_FUTURE_DATA without firing canplaythrough for short remote clips.
      const oncanplay = async (ev: Event) => {
        const currentAudioElement = ev.currentTarget as HTMLAudioElement;
        currentAudioElement.removeEventListener(
          "canplay",
          oncanplay
        );
        if (this.oncanplay === oncanplay) {
          this.oncanplay = undefined;
        }
        log.log("oncanplay");
        await playClip(true);
      };
      this.oncanplay = oncanplay;
      this.audioElement.addEventListener("canplay", oncanplay);

      this.audioElement.setAttribute("src", this.currentAudioUrl);
    } else {
      log.log("playMediaOverlaysAudio() - playClip()");
      await playClip(false);
    }
  }

  async playMediaOverlays(
    textHref: string,
    rootMo: MediaOverlayNode,
    textFragmentIDChain: Array<string | null> | undefined
  ) {
    log.log("playMediaOverlays()");

    let textFragmentIDChain_ = textFragmentIDChain
      ? textFragmentIDChain.filter((id) => id)
      : undefined;
    if (textFragmentIDChain_ && textFragmentIDChain_.length === 0) {
      textFragmentIDChain_ = undefined;
    }

    let moTextAudioPair = this.findDepthFirstTextAudioPair(
      textHref,
      rootMo,
      textFragmentIDChain_
    );
    if (!moTextAudioPair && textFragmentIDChain_) {
      log.log(
        "playMediaOverlays() - findDepthFirstTextAudioPair() SECOND CHANCE "
      );
      log.log(JSON.stringify(textFragmentIDChain_, null, 4));
      log.log(JSON.stringify(rootMo, null, 4));
      moTextAudioPair = this.findDepthFirstTextAudioPair(
        textHref,
        rootMo,
        undefined
      );
    }

    if (moTextAudioPair) {
      if (moTextAudioPair.Audio) {
        log.log("playMediaOverlays() - playMediaOverlaysAudio()");
        this.mediaOverlayRoot = rootMo;
        this.mediaOverlayGenerator = this.textAudioPairGenerator(rootMo);
        // Spol generatoren frem til startparet, slik at neste next() gir
        // paret etter det som spilles nå. Uten dette spilles startparet to
        // ganger i bøker uten clipBegin/clipEnd (der tidsfilteret i
        // mediaOverlaysNext() ikke kan hoppe over allerede spilte par).
        while (true) {
          const next = this.mediaOverlayGenerator.next();
          if (next.done || next.value === moTextAudioPair) {
            break;
          }
        }
        await this.playMediaOverlaysAudio(
          moTextAudioPair,
          undefined,
          undefined
        );
      }
    } else {
      log.log("playMediaOverlays() - !moTextAudioPair " + textHref);
    }
  }

  ontimeupdate = async (_v: Event) => {
    log.log("ontimeupdate");
    this.trackCurrentTime();
  };

  ensureOnTimeUpdate = (remove: boolean, replace: boolean) => {
    if (remove) {
      // Cancel a pending (trailing) autoscroll to the previous sentence.
      // Otherwise it scrolls back to the old position up to 500 ms after the
      // user has navigated elsewhere in the same resource.
      this.throttledScrollIntoView.cancel();
      if (this.__ontimeupdate) {
        this.__ontimeupdate = false;
        if (this.audioElement) {
          this.audioElement.removeEventListener(
            "timeupdate",
            this.ontimeupdate
          );
        }
        cancelAnimationFrame(this.myReq);
      }
    } else {
      if (!this.__ontimeupdate || replace) {
        this.__ontimeupdate = true;
        if (replace) {
          if (this.audioElement) {
            this.audioElement.removeEventListener(
              "timeupdate",
              this.ontimeupdate
            );
          }
          this.audioElement.addEventListener("timeupdate", this.ontimeupdate);
        }
      }
    }
  };

  mediaOverlayHighlight(id: string | undefined) {
    log.log("moHighlight:  ## " + id);
    let classActive = this.publication.Metadata?.MediaOverlay?.ActiveClass;
    if (!classActive) {
      classActive = this.settings.color;
    }
    const styleAttr =
      this.navigator.iframes[0].contentDocument?.documentElement.getAttribute(
        "style"
      );
    const isNight = styleAttr
      ? styleAttr.indexOf("readium-night-on") > 0
      : false;
    const isSepia = styleAttr
      ? styleAttr.indexOf("readium-sepia-on") > 0
      : false;

    if (
      (this.publication.Metadata.Rendition?.Layout ?? "unknown") !== "fixed"
    ) {
      classActive =
        isNight || isSepia
          ? R2_MO_CLASS_ACTIVE
          : classActive
            ? classActive
            : R2_MO_CLASS_ACTIVE;
    }

    if (this.pid) {
      let prevElement;

      if (this.currentLinkIndex === 0) {
        prevElement = this.navigator.iframes[0].contentDocument?.getElementById(
          this.pid
        );
      } else {
        prevElement = this.navigator.iframes[1].contentDocument?.getElementById(
          this.pid
        );
      }

      if (prevElement) {
        prevElement.classList.remove(classActive);
      }
    }

    let current;
    if (id) {
      if (this.currentLinkIndex === 0) {
        current = this.navigator.iframes[0].contentDocument?.getElementById(id);
      } else {
        current = this.navigator.iframes[1].contentDocument?.getElementById(id);
      }
      if (current) {
        current.classList.add(classActive);
      }
      this.pid = id;
    }
    if (
      current &&
      (this.publication.Metadata.Rendition?.Layout ?? "unknown") !== "fixed"
    ) {
      this.throttledScrollIntoView(current as HTMLElement);
    }
  }
  private throttledScrollIntoView = throttle((element: HTMLElement) => {
    element.scrollIntoView({
      block: "center",
      behavior: "smooth",
    });
  }, 500);
}
