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

			IReadOnlyDictionary<int, UgsBadgeState> oldStates = job.GetUgsBadgeStates(graph, update.OldStates);
			IReadOnlyDictionary<int, UgsBadgeState> newStates = job.GetUgsBadgeStates(graph, update.NewStates);

			Uri jobUrl = new Uri(_serverInfo.DashboardUrl, $"job/{job.Id}");

			List<BadgeInput> badges = new List<BadgeInput>();
			foreach (int labelIdx in oldStates.Keys.Union(newStates.Keys))
			{
				ILabel label = graph.Labels[labelIdx];
				if (label.UgsName == null)
				{
					continue;
				}

				bool hadOld = oldStates.TryGetValue(labelIdx, out UgsBadgeState oldState);
				if (!newStates.TryGetValue(labelIdx, out UgsBadgeState newState))
				{
					newState = UgsBadgeState.Skipped;
				}
				if (hadOld && oldState == newState)
				{
					continue;
				}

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
