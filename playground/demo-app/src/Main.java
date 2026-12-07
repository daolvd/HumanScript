public class Main {
    public static void main(String[] args) {
        Calculator calc = new Calculator();
        if (calc.add(2, 3) != 5) throw new AssertionError("add");
        if (calc.multiply(4, 5) != 20) throw new AssertionError("multiply");
        if (calc.average(new int[] {1, 2, 3}) != 2.0) throw new AssertionError("average");
        String msg = new Greeter("Hello").greet("World");
        if (!msg.equals("Hello, World!")) throw new AssertionError(msg);
        System.out.println("DEMO PASS");
    }
}
