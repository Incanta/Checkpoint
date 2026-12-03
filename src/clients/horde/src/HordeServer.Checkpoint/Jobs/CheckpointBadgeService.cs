// Copyright Incanta Games. All Rights Reserved.

using System.Threading.Channels;
using Checkpoint.Api;
using Checkpoint.Api.Models;
using EpicGames.Horde.Commits;
using EpicGames.Horde.Jobs;
using EpicGames.Horde.Jobs.Graphs;
using EpicGames.Horde.Streams;
using EpicGames.Horde.Ugs;
using HordeServer.Jobs.Graphs;
using HordeServer.Streams;
using HordeServer.VersionControl.Checkpoint;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace HordeServer.Jobs
{
	/// <summary>
	/// Mirrors UGS badges for jobs in Checkpoint streams onto Checkpoint build badges, so Team Sync
	/// shows "build started" and the final outcome for a changelist the same way UGS does.
	///
	/// Badges come from BuildGraph labels with a UGS name (the &lt;Badge&gt; element, or a
	/// &lt;Label UgsBadge="..."&gt;): Running maps to STARTING, and completion to SUCCESS, WARNING, or
	/// FAILURE, using Horde's own GetUgsBadgeStates mapping (the same one JobTaskSource uses for UGS
	/// metadata). A badge whose label drops out (a skipped or cancelled node) is posted as SKIPPED.
	/// </summary>
	public sealed class CheckpointBadgeService : IHostedService, IAsyncDisposable
	{
		record BadgeUpdate(IJob Job, IReadOnlyList<(LabelState, LabelOutcome)> OldStates, IReadOnlyList<(LabelState, LabelOutcome)> NewStates);

		readonly JobService _jobService;
		readonly IGraphCollection _graphCollection;
		readonly CheckpointConnectionService _connections;
		readonly IOptionsMonitor<BuildConfig> _buildConfig;
		readonly IServerInfo _serverInfo;
		readonly ILogger<CheckpointBadgeService> _logger;

		// One consumer, in event order, so a STARTING post can never land after the final outcome
		readonly Channel<BadgeUpdate> _updates = Channel.CreateUnbounded<BadgeUpdate>(new UnboundedChannelOptions { SingleReader = true });
		readonly CancellationTokenSource _stopping = new CancellationTokenSource();
		Task? _worker;

		// Badge states last posted per running job, keyed by label index. Touched only by the worker.
		readonly Dictionary<JobId, Dictionary<int, UgsBadgeState>> _posted = new Dictionary<JobId, Dictionary<int, UgsBadgeState>>();

		public CheckpointBadgeService(JobService jobService, IGraphCollection graphCollection, CheckpointConnectionService connections, IOptionsMonitor<BuildConfig> buildConfig, IServerInfo serverInfo, ILogger<CheckpointBadgeService> logger)
		{
			_jobService = jobService;
			_graphCollection = graphCollection;
			_connections = connections;
			_buildConfig = buildConfig;
			_serverInfo = serverInfo;
			_logger = logger;
		}

		/// <inheritdoc/>
		public Task StartAsync(CancellationToken cancellationToken)
		{
			_jobService.OnLabelUpdate += OnLabelUpdate;
			_worker = Task.Run(() => RunAsync(_stopping.Token), CancellationToken.None);
			return Task.CompletedTask;
		}

		/// <inheritdoc/>
		public async Task StopAsync(CancellationToken cancellationToken)
		{
			_jobService.OnLabelUpdate -= OnLabelUpdate;
			_updates.Writer.TryComplete();
			if (_worker != null)
			{
				// Drain what is queued, but give up when the host's shutdown timeout fires
				using (cancellationToken.Register(() => _stopping.Cancel()))
				{
					try
					{
						await _worker;
					}
					catch (OperationCanceledException)
					{
					}
				}
			}
		}

		/// <inheritdoc/>
		public ValueTask DisposeAsync()
		{
			_stopping.Dispose();
			return ValueTask.CompletedTask;
		}

		void OnLabelUpdate(IJob job, IReadOnlyList<(LabelState, LabelOutcome)> oldLabelStates, IReadOnlyList<(LabelState, LabelOutcome)> newLabelStates)
		{
			// Cheap filter on the event thread; everything else happens on the worker
			if (!IsCheckpointStream(job.StreamId, out _))
			{
				return;
			}
			_updates.Writer.TryWrite(new BadgeUpdate(job, oldLabelStates, newLabelStates));
		}

		bool IsCheckpointStream(StreamId streamId, out StreamConfig? streamConfig)
		{
			return _buildConfig.CurrentValue.TryGetStream(streamId, out streamConfig)
				&& String.Equals(streamConfig.VCS, CheckpointVersionControlService.VcsName, StringComparison.OrdinalIgnoreCase);
		}

		async Task RunAsync(CancellationToken cancellationToken)
		{
			await foreach (BadgeUpdate update in _updates.Reader.ReadAllAsync(cancellationToken))
			{
				try
				{
					await PostBadgesAsync(update, cancellationToken);
				}
				catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
				{
					throw;
				}
				catch (Exception ex)
				{
					// Badges are advisory: a Checkpoint outage must never affect the job itself
					_logger.LogWarning(ex, "Unable to post Checkpoint build badges for job {JobId}: {Message}", update.Job.Id, ex.Message);
				}
			}
		}

		async Task PostBadgesAsync(BadgeUpdate update, CancellationToken cancellationToken)
		{
			IJob job = update.Job;
			if (!job.ShowUgsBadges || job.PreflightCommitId != null)
			{
				return;
			}
			if (!IsCheckpointStream(job.StreamId, out StreamConfig? streamConfig) || streamConfig == null)
			{
				return;
			}

			IGraph graph = await _graphCollection.GetAsync(job.GraphHash, cancellationToken);

			// Diff against what this service last posted, not against the event's old states. Horde
			// only raises OnLabelUpdate for step transitions, while a label first appears (already
			// Starting) through a graph update that raises no event, so the step that later starts
			// running reports Starting both before and after and an old/new diff would never post it.
			IReadOnlyDictionary<int, UgsBadgeState> newStates = job.GetUgsBadgeStates(graph, update.NewStates);
			if (!_posted.TryGetValue(job.Id, out Dictionary<int, UgsBadgeState>? posted))
			{
				posted = new Dictionary<int, UgsBadgeState>();
			}

			Uri jobUrl = new Uri(_serverInfo.DashboardUrl, $"job/{job.Id}");

			List<BadgeInput> badges = new List<BadgeInput>();
			Dictionary<int, UgsBadgeState> nowPosted = new Dictionary<int, UgsBadgeState>(posted);
			foreach (int labelIdx in posted.Keys.Union(newStates.Keys))
			{
				if (labelIdx >= graph.Labels.Count)
				{
					continue;
				}
				ILabel label = graph.Labels[labelIdx];
				if (label.UgsName == null)
				{
					continue;
				}

				if (!newStates.TryGetValue(labelIdx, out UgsBadgeState newState))
				{
					newState = UgsBadgeState.Skipped;
				}
				if (posted.TryGetValue(labelIdx, out UgsBadgeState postedState) && postedState == newState)
				{
					continue;
				}
				nowPosted[labelIdx] = newState;

				CommitId? commitId = label.Change == LabelChange.Code ? job.CodeCommitId : job.CommitId;
				if (commitId == null)
				{
					continue;
				}

				badges.Add(new BadgeInput
				{
					ChangelistNumber = CheckpointCommitCollection.ToChangelistNumber(commitId),
					Name = label.UgsName,
					Group = label.UgsProject,
					State = ToCheckpointState(newState),
					Url = jobUrl.ToString(),
				});
			}

			if (badges.Count == 0)
			{
				return;
			}

			string repositoryName = streamConfig.RepositoryName ?? throw new InvalidOperationException($"Stream '{streamConfig.Id}' does not set 'repositoryName'");
			CheckpointClient client = _connections.CreateClient(streamConfig.ClusterName);
			string repoId = await _connections.GetRepoIdAsync(client, repositoryName, cancellationToken);

			int written = await client.PostBadgesAsync(repoId, badges, cancellationToken);
			_logger.LogInformation("Posted {Count} Checkpoint build badge(s) for job {JobId} in {Repo}: {Badges}", written, job.Id, repositoryName, String.Join(", ", badges.Select(x => $"{x.Name}@{x.ChangelistNumber}={x.State}")));

			// Remember what was posted (only after it succeeded, so a failed post is retried on the
			// next event). Once nothing is still Starting the job's badges are final: forget it, so
			// the map holds only running jobs. A late event for it just re-posts final states.
			if (nowPosted.Values.Any(x => x == UgsBadgeState.Starting))
			{
				_posted[job.Id] = nowPosted;
			}
			else
			{
				_posted.Remove(job.Id);
			}
		}

		static string ToCheckpointState(UgsBadgeState state) => state switch
		{
			UgsBadgeState.Starting => "STARTING",
			UgsBadgeState.Failure => "FAILURE",
			UgsBadgeState.Warning => "WARNING",
			UgsBadgeState.Success => "SUCCESS",
			_ => "SKIPPED",
		};
	}
}
