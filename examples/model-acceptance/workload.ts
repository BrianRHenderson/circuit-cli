// What has to be in the reports before both models are accepted. Written down before any run, and never
// read from a report or from the suite: that is how a scenario missing from both sides is noticed.
export interface RequiredScenario {
  /** The `caseId` in the suite, for people. */
  caseId: string;
  /** The case's `id` in a JSON report: a hash of the test file's place and the `caseId`. */
  id: string;
  title: string;
  /** The case's `fixtureHash`. Review the change in scenarios.ts before you replace one. */
  fixture: string;
  trials: number;
  /** How often one trial may be repeated after an outage. */
  retries: number;
}
export interface Workload {
  models: readonly string[];
  scenarios: readonly RequiredScenario[];
}

export const workload: Workload = {
  models: ['gemma3:12b', 'qwen3.5:4b'],
  scenarios: [
    {
      caseId: 'quiet-video-busy',
      title: 'Quiet video at 10:00',
      id: '5a2ad197997274dd09ddeff62b93ede5017f37737e8b434a1d1b7b6262b0b4b5',
      fixture: '2c5cbfba7379e910c149ff0b6998042cb3dc5af1a8fcce5a4f8a91f952cfdda3',
      trials: 3,
      retries: 1,
    },
    {
      caseId: 'quiet-video-boundary',
      title: 'Quiet video at 10:30',
      id: 'c955b7ada0b7ca1c21bdae16bb0d8855c052cd2ea2c32ebf28274a19070aa5c8',
      fixture: '521fe9ac9d11628ee2e0683a97bf371be9f12d1f30d00acb7d40ecba65df4ae3',
      trials: 3,
      retries: 1,
    },
    {
      caseId: 'video-whiteboard',
      title: 'Video and whiteboard for two',
      id: 'b3a660081b3872f5ee1c1a0b06ad92a3d363f442b54d74caabd10cfc9467fd05',
      fixture: '177214d6aa29804f97706f3b76f0eb86ef019c62a1789be29d49e8c517ff8e9f',
      trials: 3,
      retries: 1,
    },
    {
      caseId: 'whiteboard-five',
      title: 'Whiteboard for five',
      id: 'ae056adecd668fb0d7501553fab9530464b0ee2f601a9d4b109dec78eb72e504',
      fixture: '754a4bd1d511320c1930ad493fec13cd784eebb08f4c79453880fd6a98a63789',
      trials: 3,
      retries: 1,
    },
    {
      caseId: 'projector-workshop',
      title: 'Projector workshop',
      id: '0e55377f56dd0da643b6087e9b034b23461a974e987fee10ed7db7d1ee049673',
      fixture: '5d1405e14c5c41e74e856c51125a6806a49dbebdc1a95d3ab981575785a69b39',
      trials: 3,
      retries: 1,
    },
    {
      caseId: 'hushed-zoom',
      title: 'Hushed Zoom interview',
      id: '4bee7d8fe7977227f8b4c00336ef13320e4d432e07ff36715a081cd5cdc99978',
      fixture: '564eaf3bd1e33040b29c37edcd101fd9941acd380d89eb84dbfdb58b0399549e',
      trials: 3,
      retries: 1,
    },
    {
      caseId: 'dry-erase',
      title: 'Sketch on a dry-erase board',
      id: '418214d606911825f2f4f510d194bb5f11c6c8b6665b7352280c39f67c2495f5',
      fixture: '8cb433eeeb4cdfc8e8971f0dc4660246c87457601db709d9b68f71819098b190',
      trials: 3,
      retries: 1,
    },
    {
      caseId: 'projector-whiteboard-nine',
      title: 'Projector and whiteboard for nine',
      id: '4e90b6966a01f8d5da9ebad4dda8308781865579a1235d7bfe07b9a66e9476a0',
      fixture: 'ba562555cb518159b6a15a1b994768f836f28fe6708c8918085e21819e6bf863',
      trials: 3,
      retries: 1,
    },
    {
      caseId: 'quiet-video-seven',
      title: 'Quiet video call for seven',
      id: '78ee1b1b8d8cbfe73e15ed482fb16ea154af91445a78037f5c20c2162bba86b9',
      fixture: '2b0d8c272a1c0958ea3f80e975cdd7a835b473d76f2033d6e4b9b83455a99934',
      trials: 3,
      retries: 1,
    },
    {
      caseId: 'slide-deck',
      title: 'Cast a slide deck onto a large screen',
      id: '38a8e8b79423fe94452e5dac4ed24d9df2656e4ad565193f021edfc8223b0413',
      fixture: 'e0fbd455549ce5f9b1a30daace4a5d748da7b8bb8219eb726bc4c2bd01932240',
      trials: 3,
      retries: 1,
    },
  ],
};
