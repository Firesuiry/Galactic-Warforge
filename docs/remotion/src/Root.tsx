import {Composition} from 'remotion';
import {AiBattleVideo, aiBattleDurationInFrames} from './AiBattleVideo';
import {
  GalacticWarFactoryDesignVideo,
  galacticWarFactoryDesignDurationInFrames,
} from './GalacticWarFactoryDesignVideo';
import {SiliconWorldIntroVideo, introDurationInFrames} from './SiliconWorldIntroVideo';
import {WarCommentaryVideo, warCommentaryDurationInFrames} from './WarCommentary';
import {WarBroadcastVideo, warBroadcastDurationInFrames} from './WarBroadcast';

export const RemotionRoot = () => {
  return (
    <>
      <Composition
        id="SiliconWorldIntro"
        component={SiliconWorldIntroVideo}
        durationInFrames={introDurationInFrames}
        fps={30}
        width={1920}
        height={1080}
      />
      <Composition
        id="GalacticWarFactoryDesign"
        component={GalacticWarFactoryDesignVideo}
        durationInFrames={galacticWarFactoryDesignDurationInFrames}
        fps={30}
        width={1920}
        height={1080}
      />
      <Composition
        id="AiBattle"
        component={AiBattleVideo}
        durationInFrames={aiBattleDurationInFrames}
        fps={30}
        width={1920}
        height={1080}
      />
      <Composition
        id="WarCommentary"
        component={WarCommentaryVideo}
        durationInFrames={warCommentaryDurationInFrames}
        fps={30}
        width={1920}
        height={1080}
      />
      <Composition
        id="WarBroadcast"
        component={WarBroadcastVideo}
        durationInFrames={warBroadcastDurationInFrames}
        fps={30}
        width={1920}
        height={1080}
      />
    </>
  );
};
