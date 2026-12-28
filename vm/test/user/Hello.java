import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.Random;

// A plain Java program for the benchmarks: a hash map, a sort and strings.
public class Hello {
    public static void main(String[] args) {
        Random random = new Random(1);
        Map<String, Integer> counts = new HashMap<>();
        for (int i = 0; i < 200000; i++) {
            counts.merge("k" + random.nextInt(5000), 1, Integer::sum);
        }
        ArrayList<Map.Entry<String, Integer>> list = new ArrayList<>(counts.entrySet());
        list.sort(Map.Entry.comparingByValue());
        StringBuilder out = new StringBuilder();
        for (Map.Entry<String, Integer> e : list.subList(0, 10)) {
            out.append(e.getKey()).append('=').append(e.getValue()).append(' ');
        }
        System.out.println(out);
        System.out.println("done");
    }
}
