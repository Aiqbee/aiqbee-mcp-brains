import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NeuronService } from './neuron-service.js';
import { ApiClient } from './api-client.js';
import type { PaginatedResponse, NeuronDto, NeuronTypeDto, SynapseDto } from './types.js';

function createMockApiClient() {
  return {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  } as unknown as ApiClient;
}

function paginated<T>(records: T[], page = 1, totalPages = 1, totalRecords = records.length): PaginatedResponse<T> {
  return { records, totalRecords, page, totalPages };
}

const BRAIN_ID = 'brain-001';

describe('NeuronService', () => {
  let api: ApiClient;
  let service: NeuronService;

  beforeEach(() => {
    api = createMockApiClient();
    service = new NeuronService(api);
  });

  describe('getBrainCounts', () => {
    it('fetches counts from paginated endpoints', async () => {
      (api.get as any)
        .mockResolvedValueOnce({ totalRecords: 42 })
        .mockResolvedValueOnce({ totalRecords: 5 })
        .mockResolvedValueOnce({ totalRecords: 30 });

      const counts = await service.getBrainCounts(BRAIN_ID);

      expect(counts).toEqual({ neurons: 42, neuronTypes: 5, synapses: 30 });
      expect(api.get).toHaveBeenCalledTimes(3);
      // Verify pageSize=1 for count-only queries
      expect((api.get as any).mock.calls[0][0]).toContain('pageSize=1');
    });
  });

  describe('listNeurons', () => {
    it('fetches single page of neurons', async () => {
      const neurons: NeuronDto[] = [
        { id: 'n1', name: 'Test', brainId: BRAIN_ID, neuronTypeId: 'nt1' },
      ];
      (api.get as any).mockResolvedValueOnce(paginated(neurons));

      const result = await service.listNeurons(BRAIN_ID);

      expect(result).toEqual(neurons);
      expect(api.get).toHaveBeenCalledOnce();
    });

    it('paginates across multiple pages', async () => {
      const page1: NeuronDto[] = [{ id: 'n1', name: 'A', brainId: BRAIN_ID, neuronTypeId: 'nt1' }];
      const page2: NeuronDto[] = [{ id: 'n2', name: 'B', brainId: BRAIN_ID, neuronTypeId: 'nt1' }];

      (api.get as any)
        .mockResolvedValueOnce(paginated(page1, 1, 2))
        .mockResolvedValueOnce(paginated(page2, 2, 2));

      const result = await service.listNeurons(BRAIN_ID);

      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('n1');
      expect(result[1].id).toBe('n2');
      expect(api.get).toHaveBeenCalledTimes(2);
    });
  });

  describe('listNeuronTypes', () => {
    it('returns neuron types from single page', async () => {
      const types: NeuronTypeDto[] = [
        { id: 'nt1', name: 'Practice', brainId: BRAIN_ID, isFileType: false },
      ];
      (api.get as any).mockResolvedValueOnce(paginated(types));

      const result = await service.listNeuronTypes(BRAIN_ID);

      expect(result).toEqual(types);
    });
  });

  describe('listSynapses', () => {
    it('paginates across multiple pages', async () => {
      const page1: SynapseDto[] = [{ id: 's1', sourceNeuronId: 'n1', targetNeuronId: 'n2', brainId: BRAIN_ID }];
      const page2: SynapseDto[] = [{ id: 's2', sourceNeuronId: 'n2', targetNeuronId: 'n3', brainId: BRAIN_ID }];

      (api.get as any)
        .mockResolvedValueOnce(paginated(page1, 1, 2))
        .mockResolvedValueOnce(paginated(page2, 2, 2));

      const result = await service.listSynapses(BRAIN_ID);

      expect(result).toHaveLength(2);
    });
  });

  describe('updateNeuron', () => {
    it('sends PUT with correct data', async () => {
      const updated: NeuronDto = { id: 'n1', name: 'Updated', content: 'new', brainId: BRAIN_ID, neuronTypeId: 'nt1' };
      (api.put as any).mockResolvedValueOnce(updated);

      const result = await service.updateNeuron('n1', {
        name: 'Updated',
        content: 'new',
        neuronTypeId: 'nt1',
      });

      expect(api.put).toHaveBeenCalledWith('/api/neurons/n1', {
        name: 'Updated',
        content: 'new',
        neuronTypeId: 'nt1',
      });
      expect(result).toEqual(updated);
    });
  });

  describe('list progress', () => {
    it('reports running and total counts after each page', async () => {
      const page1: NeuronDto[] = [{ id: 'n1', name: 'A', brainId: BRAIN_ID, neuronTypeId: 'nt1' }];
      const page2: NeuronDto[] = [{ id: 'n2', name: 'B', brainId: BRAIN_ID, neuronTypeId: 'nt1' }];
      (api.get as any)
        .mockResolvedValueOnce(paginated(page1, 1, 2, 2))
        .mockResolvedValueOnce(paginated(page2, 2, 2, 2));
      const progress = vi.fn();

      await service.listNeurons(BRAIN_ID, progress);

      expect(progress.mock.calls).toEqual([[1, 2], [2, 2]]);
    });
  });

  describe('getNeuron', () => {
    it('fetches one neuron by id', async () => {
      (api.get as any).mockResolvedValueOnce({ id: 'n1' });

      await service.getNeuron('n1');

      expect(api.get).toHaveBeenCalledWith('/api/neurons/n1');
    });
  });

  describe('getGraph', () => {
    it('requests the graph with no query by default', async () => {
      (api.get as any).mockResolvedValueOnce({});

      await service.getGraph(BRAIN_ID);

      expect(api.get).toHaveBeenCalledWith('/api/brains/brain-001/graph');
    });

    it('passes limit, focus and depth', async () => {
      (api.get as any).mockResolvedValueOnce({});

      await service.getGraph(BRAIN_ID, { limit: 300, focusNeuronId: 'n1', depth: '1' });

      expect(api.get).toHaveBeenCalledWith('/api/brains/brain-001/graph?limit=300&focusNeuronId=n1&depth=1');
    });
  });

  describe('getGraphPage', () => {
    it('omits the cursor on the first page', async () => {
      (api.get as any).mockResolvedValueOnce({});

      await service.getGraphPage(BRAIN_ID, 1000);

      expect(api.get).toHaveBeenCalledWith('/api/brains/brain-001/graph/pages?pageSize=1000');
    });

    it('URL-encodes the opaque cursor', async () => {
      (api.get as any).mockResolvedValueOnce({});

      await service.getGraphPage(BRAIN_ID, 1000, 'a+b/c=');

      expect(api.get).toHaveBeenCalledWith('/api/brains/brain-001/graph/pages?pageSize=1000&cursor=a%2Bb%2Fc%3D');
    });
  });
});
