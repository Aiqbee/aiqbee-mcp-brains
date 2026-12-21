import { ApiClient } from './api-client.js';
import type {
  BrainCounts,
  BrainGraphDto,
  BrainGraphPageDto,
  BrainGraphQuery,
  NeuronDto,
  NeuronTypeDto,
  SynapseDto,
  PaginatedResponse,
} from './types.js';

/** Called after each page of a list request, with the running and total record counts. */
export type ListProgress = (loaded: number, total: number) => void;

const LIST_PAGE_SIZE = 255;

export class NeuronService {
  constructor(private readonly api: ApiClient) {}

  async getBrainCounts(brainId: string): Promise<BrainCounts> {
    const [neurons, neuronTypes, synapses] = await Promise.all([
      this.api.get<PaginatedResponse<unknown>>(
        `/api/neurons?brainId=${brainId}&pageSize=1`
      ),
      this.api.get<PaginatedResponse<unknown>>(
        `/api/neuron-types?brainId=${brainId}&pageSize=1`
      ),
      this.api.get<PaginatedResponse<unknown>>(
        `/api/synapses?brainId=${brainId}&pageSize=1`
      ),
    ]);

    return {
      neurons: neurons?.totalRecords ?? 0,
      neuronTypes: neuronTypes?.totalRecords ?? 0,
      synapses: synapses?.totalRecords ?? 0,
    };
  }

  /** Every neuron in the brain, with content. Works on cloud and Hive Server. */
  async listNeurons(brainId: string, onProgress?: ListProgress): Promise<NeuronDto[]> {
    return this.listAll<NeuronDto>(`/api/neurons?brainId=${brainId}`, onProgress);
  }

  async listNeuronTypes(brainId: string): Promise<NeuronTypeDto[]> {
    const resp = await this.api.get<PaginatedResponse<NeuronTypeDto>>(
      `/api/neuron-types?brainId=${brainId}&pageSize=255`
    );
    return resp?.records ?? [];
  }

  /** Every synapse in the brain. Works on cloud and Hive Server. */
  async listSynapses(brainId: string, onProgress?: ListProgress): Promise<SynapseDto[]> {
    return this.listAll<SynapseDto>(`/api/synapses?brainId=${brainId}`, onProgress);
  }

  async getNeuron(neuronId: string): Promise<NeuronDto> {
    return this.api.get<NeuronDto>(`/api/neurons/${encodeURIComponent(neuronId)}`);
  }

  /**
   * A bounded graph of the brain without content: the most connected neurons first, or the
   * neighbourhood of a focus neuron. The server clamps `limit` to 1..2000.
   */
  async getGraph(brainId: string, query: BrainGraphQuery = {}): Promise<BrainGraphDto> {
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.focusNeuronId) params.set('focusNeuronId', query.focusNeuronId);
    if (query.depth) params.set('depth', query.depth);
    const qs = params.toString();
    return this.api.get<BrainGraphDto>(`/api/brains/${encodeURIComponent(brainId)}/graph${qs ? `?${qs}` : ''}`);
  }

  /** One page of the whole graph, in the same order as {@link getGraph} without a focus. */
  async getGraphPage(brainId: string, pageSize: number, cursor?: string): Promise<BrainGraphPageDto> {
    const params = new URLSearchParams({ pageSize: String(pageSize) });
    if (cursor) params.set('cursor', cursor);
    return this.api.get<BrainGraphPageDto>(`/api/brains/${encodeURIComponent(brainId)}/graph/pages?${params}`);
  }

  async updateNeuron(neuronId: string, data: { name: string; content: string; neuronTypeId: string }): Promise<NeuronDto> {
    return this.api.put<NeuronDto>(`/api/neurons/${neuronId}`, data);
  }

  private async listAll<T>(basePath: string, onProgress?: ListProgress): Promise<T[]> {
    const all: T[] = [];
    let page = 1;
    while (true) {
      const resp = await this.api.get<PaginatedResponse<T>>(
        `${basePath}&pageSize=${LIST_PAGE_SIZE}&pageNumber=${page}`
      );
      if (!resp?.records || resp.records.length === 0) break;
      all.push(...resp.records);
      onProgress?.(all.length, resp.totalRecords ?? all.length);
      if (page >= resp.totalPages) break;
      page++;
    }
    return all;
  }
}
